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
  constructor(message, code = -32e3) {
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
  if (error instanceof ProtocolError) return { code: -32602, message: error.message };
  if (error instanceof ResultError) return { code: -32603, message: error.message };
  if (error instanceof PluginError && Number.isSafeInteger(error.code)) {
    return { code: error.code, message: error.message.slice(0, 1024).toWellFormed() };
  }
  return { code: -32603, message: "\u63D2\u4EF6\u6267\u884C\u5931\u8D25" };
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
    }
  };
}

// plugins/timeline/src/constants.mjs
var MINUTE_MS = 6e4;
var HISTORY_MS = 7 * 24 * 60 * MINUTE_MS;
var CONTROL_WAIT_MS = 2 * MINUTE_MS;
var MAX_ANNOTATIONS = 512;
var DEFAULT_MAX_TASKS = 500;
var DEFAULT_MAX_TREES = 30;
var DEFAULT_REMINDER_ITERATIONS = 24;
var DEFAULT_INTERVAL_MS = 15 * 6e4;
var DEFAULT_ROLLUP_FACTORS = [4, 4];
var DEFAULT_REPORT_MAX_TOKENS = 4096;
var CHECKPOINT_BYTES = 2 * 1024 * 1024;
var DEFAULT_TASK_PROMPT = "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.";
var DEFAULT_SUMMARY_PROMPT = "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.";
var REPORT_STYLE = `Write a report only. Use ASD-STE100 clarity principles in the required language: plain words, active voice, and self-contained sentences. Name the affected capability or problem, the result, and its impact on the goal. Distinguish verified outcomes, findings from inspection, claims, and plans. Use only supported facts.
State what the work found or changed. For example, write "Import can erase saved notes without confirmation." Give counts only when they answer the user's question, and explain what they measure. Use names a reader can understand without the conversation. Omit internal identifiers, jargon, metaphors, and irrelevant implementation details.
Return only JSON: {"progress":["<result and impact>","<evidence>","<remaining gap or decided next step>"],"uncertainties":[],"userActions":[]}. Use 1\u20134 progress items, normally 3\u20134 when supported. Make the first item a standalone preview. Use later items for evidence, limits, or a decided next step. Preserve distinct findings in rollups and merge repeated results.
Each item is plain text on one line, at most 320 characters, or 160 for Chinese or Japanese. List up to two evidenced unresolved decisions in uncertainties. Label recommendations as proposals. List up to two useful actions the user can take in parallel now in userActions. Omit routine approvals and the agent's own work. Use empty arrays for groups with no applicable items.`;
var DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  reportsEnabled: true,
  intervalMs: DEFAULT_INTERVAL_MS,
  rollupFactors: [...DEFAULT_ROLLUP_FACTORS],
  language: "ui",
  progressDecimals: 2,
  segmentedProgress: true,
  reminderIterations: DEFAULT_REMINDER_ITERATIONS,
  taskPrompt: DEFAULT_TASK_PROMPT,
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  levelPrompts: [],
  reportMaxTokens: DEFAULT_REPORT_MAX_TOKENS
});
var TIMELINE_LANGUAGES = [
  "ui",
  "chat",
  "en",
  "zh-CN",
  "ja",
  "es",
  "fr",
  "de",
  "ru",
  "pt"
];
function defaultSettings() {
  return {
    ...DEFAULT_SETTINGS,
    rollupFactors: [...DEFAULT_SETTINGS.rollupFactors],
    levelPrompts: [...DEFAULT_SETTINGS.levelPrompts]
  };
}
function effectiveIntervalMs(settings) {
  const value = Number(settings?.intervalMs);
  if (!Number.isFinite(value)) return DEFAULT_INTERVAL_MS;
  return Math.min(864e5, Math.max(6e4, Math.trunc(value)));
}
function effectiveRollupFactors(settings) {
  const raw = settings?.rollupFactors;
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_ROLLUP_FACTORS];
  return raw.slice(0, 4).map((value) => Number(value));
}
function effectiveReminderIterations(settings) {
  const value = Number(settings?.reminderIterations);
  if (!Number.isFinite(value)) return DEFAULT_REMINDER_ITERATIONS;
  return Math.max(1, Math.trunc(value));
}
function effectiveSummaryPrompt(settings) {
  const value = settings?.summaryPrompt;
  return typeof value === "string" && value.trim().length > 0 ? value : DEFAULT_SUMMARY_PROMPT;
}
function effectiveReportMaxTokens(settings) {
  const value = Number(settings?.reportMaxTokens);
  if (!Number.isFinite(value)) return DEFAULT_REPORT_MAX_TOKENS;
  return Math.min(32768, Math.max(256, Math.trunc(value)));
}
function isEnabled(settings) {
  return settings?.enabled !== false;
}
function isReportsEnabled(settings) {
  return settings?.reportsEnabled !== false;
}

// plugins/timeline/src/timeline-core.mjs
import { createHash, randomBytes } from "node:crypto";
var TASK_STATUSES = ["pending", "active", "paused", "blocked", "done", "retired"];
var PRIORITIES = ["P0", "P1", "P2", "P3"];
var TASK_MODES = ["serial", "parallel"];
var EPSILON = Number.EPSILON;
var hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function newId(kind, seed = null) {
  let hex;
  if (seed != null) {
    hex = createHash("sha256").update(String(seed), "utf8").digest("hex");
  } else {
    hex = randomBytes(16).toString("hex");
  }
  return `${kind}-${hex.slice(0, 16)}`;
}
function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ""));
  if (chars.length <= maxChars) return chars.join("");
  return chars.slice(0, maxChars).join("");
}
function firstSentence(text) {
  const trimmed = String(text ?? "").trim();
  const chars = Array.from(trimmed);
  const stop = /* @__PURE__ */ new Set([".", "!", "?", "\u3002", "\uFF01", "\uFF1F", "\n", ";"]);
  let cut = chars.length;
  for (let i = 0; i < chars.length; i++) {
    if (stop.has(chars[i])) {
      cut = i;
      break;
    }
  }
  const head = chars.slice(0, cut).join("").trim();
  return head.length > 0 ? head : null;
}
function validateId(raw, label) {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > 80) {
    throw new Error(`${label} must be 1\u201380 characters.`);
  }
  return trimmed;
}
function cloneDone(done, fallback = [0, 1]) {
  if (Array.isArray(done) && done.length === 2) {
    return [Number(done[0]), Number(done[1])];
  }
  return [...fallback];
}
function cloneRevision(rev) {
  return {
    parent: rev.parent ?? null,
    title: rev.title ?? "",
    description: rev.description ?? "",
    status: rev.status ?? "pending",
    progress: typeof rev.progress === "number" ? rev.progress : 0,
    done: cloneDone(rev.done),
    weight: typeof rev.weight === "number" ? rev.weight : 1,
    note: rev.note ?? "",
    details: rev.details ?? "",
    priority: rev.priority ?? null,
    at: typeof rev.at === "number" ? rev.at : 0,
    previousProgress: typeof rev.previousProgress === "number" ? rev.previousProgress : null
  };
}
function cloneTask(task) {
  return {
    id: task.id,
    parent: task.parent ?? null,
    title: task.title ?? "",
    description: task.description ?? "",
    status: task.status ?? "pending",
    done: cloneDone(task.done),
    timeShare: typeof task.timeShare === "number" ? task.timeShare : typeof task.weight === "number" ? task.weight : 1,
    remaining: task.remaining === void 0 ? null : task.remaining,
    mode: task.mode === "parallel" ? "parallel" : "serial",
    note: task.note ?? "",
    details: task.details ?? "",
    priority: task.priority ?? null,
    history: Array.isArray(task.history) ? task.history.map(cloneRevision) : [],
    createdAt: typeof task.createdAt === "number" ? task.createdAt : 0,
    updatedAt: typeof task.updatedAt === "number" ? task.updatedAt : 0
  };
}
function cloneTree(tree) {
  const out = {
    id: tree.id,
    title: tree.title ?? "",
    description: tree.description ?? "",
    tasks: Array.isArray(tree.tasks) ? tree.tasks.map(cloneTask) : [],
    createdAt: typeof tree.createdAt === "number" ? tree.createdAt : 0
  };
  if (tree.lastTaskUpdate != null) out.lastTaskUpdate = tree.lastTaskUpdate;
  return out;
}
function normalizeTarget(target) {
  if (!isPlainObject2(target)) throw new Error("Invalid Timeline annotation target.");
  if (target.kind === "tree") {
    if (typeof target.tree !== "string") throw new Error("Invalid Timeline annotation target.");
    return { kind: "tree", tree: target.tree };
  }
  if (target.kind === "task") {
    if (typeof target.tree !== "string" || typeof target.task !== "string") {
      throw new Error("Invalid Timeline annotation target.");
    }
    return { kind: "task", tree: target.tree, task: target.task };
  }
  if (target.kind === "report") {
    if (typeof target.report !== "string") throw new Error("Invalid Timeline annotation target.");
    return { kind: "report", report: target.report };
  }
  throw new Error("Invalid Timeline annotation target.");
}
function targetsEqual(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === "tree") return left.tree === right.tree;
  if (left.kind === "task") return left.tree === right.tree && left.task === right.task;
  return left.report === right.report;
}
function cloneAnnotation(annotation) {
  const out = {
    id: annotation.id,
    target: normalizeTarget(annotation.target),
    text: annotation.text ?? "",
    createdAt: typeof annotation.createdAt === "number" ? annotation.createdAt : 0,
    reply: annotation.reply ? {
      text: annotation.reply.text ?? "",
      createdAt: typeof annotation.reply.createdAt === "number" ? annotation.reply.createdAt : 0
    } : null
  };
  if (annotation.control != null) {
    out.control = {
      action: annotation.control.action,
      delivery: annotation.control.delivery ?? "sending",
      outcome: annotation.control.outcome ? {
        status: annotation.control.outcome.status,
        at: annotation.control.outcome.at
      } : null
    };
  }
  return out;
}
function cloneReport(report) {
  const out = {
    id: report.id,
    level: typeof report.level === "number" ? report.level : 0,
    start: report.start ?? 0,
    end: report.end ?? 0,
    policy: report.policy ?? "[]",
    children: Array.isArray(report.children) ? [...report.children] : [],
    source: report.source === "model" ? "model" : "no-activity",
    toolCount: typeof report.toolCount === "number" ? report.toolCount : 0,
    covered: typeof report.covered === "number" ? report.covered : 0,
    contextSeq: typeof report.contextSeq === "number" ? report.contextSeq : 0,
    summary: {
      progress: Array.isArray(report.summary?.progress) ? [...report.summary.progress] : [],
      uncertainties: Array.isArray(report.summary?.uncertainties) ? [...report.summary.uncertainties] : [],
      userActions: Array.isArray(report.summary?.userActions) ? [...report.summary.userActions] : []
    }
  };
  if (report.createdAt != null) out.createdAt = report.createdAt;
  if (report.workMs != null) out.workMs = report.workMs;
  if (report.ranges != null) {
    out.ranges = report.ranges.map((range) => [range[0], range[1]]);
  }
  return out;
}
function cloneView(view) {
  return {
    trees: Array.isArray(view?.trees) ? view.trees.map(cloneTree) : [],
    annotations: Array.isArray(view?.annotations) ? view.annotations.map(cloneAnnotation) : [],
    activeTreeId: view?.activeTreeId ?? null,
    reports: Array.isArray(view?.reports) ? view.reports.map(cloneReport) : [],
    error: view?.error ?? null
  };
}
function measureAll(tasks) {
  const children = /* @__PURE__ */ new Map();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const key = task.parent ?? null;
    const list = children.get(key);
    if (list) list.push(task);
    else children.set(key, [task]);
  }
  function visit(id, mode) {
    const rows = children.get(id);
    if (!rows) return void 0;
    const values = [];
    for (const task of rows) {
      const child = visit(task.id, task.mode);
      const measure = child ?? (() => {
        const progress2 = task.status === "done" ? 1 : clamp(task.done[0] / task.done[1], 0, 1);
        const remaining2 = task.status === "done" ? 0 : task.remaining;
        return { progress: progress2, remaining: remaining2, status: task.status };
      })();
      result.set(task.id, measure);
      values.push([task, measure]);
    }
    const largest = Math.max(...rows.map((t) => t.timeShare), Number.MIN_VALUE);
    const total = values.reduce((sum, [t]) => sum + t.timeShare / largest, 0);
    let status;
    if (values.every(([, m]) => m.status === "done")) status = "done";
    else if (values.some(([, m]) => m.status === "active")) status = "active";
    else if (values.some(([, m]) => m.status === "blocked")) status = "blocked";
    else if (values.some(([, m]) => m.status === "paused")) status = "paused";
    else status = "pending";
    let progress;
    if (status === "done") {
      progress = 1;
    } else if (total <= 0) {
      progress = 0;
    } else {
      const weighted = values.reduce(
        (sum, [t, m]) => sum + t.timeShare / largest * m.progress,
        0
      );
      progress = Math.min(weighted / total, 0.9999);
    }
    let remaining;
    if (values.some(([, m]) => m.remaining == null)) {
      remaining = null;
    } else if (mode === "parallel") {
      remaining = values.reduce((max, [, m]) => Math.max(max, m.remaining), 0);
    } else {
      remaining = values.reduce((sum, [, m]) => sum + m.remaining, 0);
    }
    const out = { progress, remaining, status };
    result.set(id, out);
    return out;
  }
  const result = /* @__PURE__ */ new Map();
  visit(null, "serial");
  return result;
}
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function prioritiesOf(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const result = /* @__PURE__ */ new Map();
  const visiting = /* @__PURE__ */ new Set();
  function visit(task) {
    if (result.has(task.id)) return result.get(task.id) ?? null;
    if (visiting.has(task.id)) return task.priority ?? null;
    visiting.add(task.id);
    let p = task.priority ?? null;
    if (p == null) {
      const parent = task.parent != null ? byId.get(task.parent) : void 0;
      if (parent) p = visit(parent);
    }
    visiting.delete(task.id);
    result.set(task.id, p);
    return p;
  }
  for (const task of tasks) visit(task);
  return result;
}
function prioritizedTasks(trees, limit) {
  const items = [];
  for (const tree of trees) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks.filter((t) => t.status !== "retired").map((t) => t.parent).filter((p) => p != null)
    );
    for (const task of tree.tasks) {
      if (!parents.has(task.id) && (task.status === "active" || task.status === "pending")) {
        const prio = prios.get(task.id);
        if (prio != null) {
          items.push({
            tree: tree.id,
            task: task.id,
            title: task.title,
            priority: prio,
            status: task.status
          });
        }
      }
    }
  }
  items.sort((a, b) => a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0);
  return items.slice(0, limit);
}
function descendantLeavesHint(order, tasks, groupId) {
  const leaves = [];
  for (const cid of order) {
    const candidate = tasks.get(cid);
    if (!candidate || candidate.status === "retired") continue;
    let isDescendant = false;
    let cur = candidate.parent;
    const seen = /* @__PURE__ */ new Set();
    while (cur != null && !seen.has(cur)) {
      seen.add(cur);
      if (cur === groupId) {
        isDescendant = true;
        break;
      }
      cur = tasks.get(cur)?.parent ?? null;
    }
    if (!isDescendant) continue;
    const hasChildren = order.some((otherId) => {
      const other = tasks.get(otherId);
      return other && other.parent === cid && other.status !== "retired";
    });
    if (!hasChildren) leaves.push(`${candidate.id} [${candidate.status}]`);
  }
  const MAX_LISTED = 8;
  if (leaves.length > MAX_LISTED) {
    const extra = leaves.length - MAX_LISTED;
    return `${leaves.slice(0, MAX_LISTED).join(", ")} (+${extra} more)`;
  }
  return leaves.length === 0 ? "none" : leaves.join(", ");
}
function parseTaskPatches(raw) {
  if (!Array.isArray(raw)) throw new Error("tasks must be an array");
  return raw.map((item, index) => {
    if (!isPlainObject2(item)) throw new Error(`tasks[${index}] must be an object`);
    if (typeof item.id !== "string") throw new Error(`missing string field \`id\` at tasks[${index}]`);
    const patch = { id: item.id };
    if (hasOwn(item, "parent") && item.parent !== void 0) {
      if (item.parent !== null && typeof item.parent !== "string") {
        throw new Error(`invalid \`parent\` at tasks[${index}]`);
      }
      patch.parent = item.parent;
    }
    for (const field of ["title", "description", "status", "mode", "note", "details"]) {
      if (!hasOwn(item, field) || item[field] === void 0) continue;
      if (typeof item[field] !== "string") {
        throw new Error(`invalid \`${field}\` at tasks[${index}]`);
      }
      patch[field] = item[field];
    }
    if (hasOwn(item, "status") && patch.status !== void 0 && !TASK_STATUSES.includes(patch.status)) {
      throw new Error(`unknown task status \`${patch.status}\``);
    }
    if (hasOwn(item, "mode") && patch.mode !== void 0 && !TASK_MODES.includes(patch.mode)) {
      throw new Error(`unknown task mode \`${patch.mode}\``);
    }
    if (hasOwn(item, "done") && item.done !== void 0) {
      if (!Array.isArray(item.done) || item.done.length !== 2 || typeof item.done[0] !== "number" || typeof item.done[1] !== "number" || !Number.isFinite(item.done[0]) || !Number.isFinite(item.done[1])) {
        throw new Error(`invalid \`done\` at tasks[${index}]`);
      }
      patch.done = [item.done[0], item.done[1]];
    }
    if (hasOwn(item, "timeShare") && item.timeShare !== void 0) {
      if (typeof item.timeShare !== "number" || !Number.isFinite(item.timeShare)) {
        throw new Error(`invalid \`weight\` at tasks[${index}]`);
      }
      patch.timeShare = item.timeShare;
    } else if (hasOwn(item, "weight") && item.weight !== void 0) {
      if (typeof item.weight !== "number" || !Number.isFinite(item.weight)) {
        throw new Error(`invalid \`weight\` at tasks[${index}]`);
      }
      patch.timeShare = item.weight;
    }
    if (hasOwn(item, "remaining") && item.remaining !== void 0) {
      if (item.remaining !== null && (typeof item.remaining !== "number" || !Number.isFinite(item.remaining))) {
        throw new Error(`invalid \`remaining\` at tasks[${index}]`);
      }
      patch.remaining = item.remaining;
    }
    if (hasOwn(item, "subtree") && item.subtree !== void 0) {
      if (typeof item.subtree !== "boolean") {
        throw new Error(`invalid \`subtree\` at tasks[${index}]`);
      }
      patch.subtree = item.subtree;
    }
    return patch;
  });
}
function patchTasks(previous, patches, at, limit, isCheckpoint) {
  if (!patches || patches.length === 0) throw new Error("Task batch cannot be empty.");
  if (patches.length > limit) throw new Error(`Task batch exceeds limit of ${limit}.`);
  const order = previous.map((t) => t.id);
  const tasks = new Map(previous.map((t) => [t.id, cloneTask(t)]));
  const seen = /* @__PURE__ */ new Set();
  const pendingNoteChecks = [];
  for (const patch of patches) {
    const id = validateId(patch.id, "task id");
    if (patch.subtree === true && patch.status !== "retired") {
      throw new Error(
        'subtree:true requires status:"retired" and a note to retire the branch.'
      );
    }
    if (seen.has(id)) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' appears more than once in this batch. Merge the changes into a single entry for '${id}' and retry.`
      );
    }
    seen.add(id);
    const before = tasks.get(id);
    const done = hasOwn(patch, "done") ? patch.done : before ? before.done : [0, 1];
    if (!Number.isFinite(done[0]) || !Number.isFinite(done[1]) || done[0] < 0 || done[1] <= 0) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' has invalid done units [${done[0]}, ${done[1]}].`
      );
    }
    if (done[0] > done[1]) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' completed units (${done[0]}) cannot exceed total units (${done[1]}).`
      );
    }
    let status;
    if (hasOwn(patch, "status")) {
      status = patch.status;
    } else if (!hasOwn(patch, "done")) {
      status = before ? before.status : "pending";
    } else if (Math.abs(done[0] - done[1]) < EPSILON || done[0] >= done[1]) {
      status = "done";
    } else if (done[0] > 0) {
      status = "active";
    } else {
      status = "pending";
    }
    let effectiveNote = null;
    if (hasOwn(patch, "note")) {
      effectiveNote = patch.note;
    } else if (hasOwn(patch, "details")) {
      const fs = firstSentence(patch.details);
      if (fs != null) effectiveNote = truncateChars(fs, 400);
    }
    const noteEmpty = effectiveNote == null || effectiveNote.trim() === "";
    if (before) {
      const stateFieldChanged = hasOwn(patch, "status") && status !== before.status || hasOwn(patch, "done") && (done[0] !== before.done[0] || done[1] !== before.done[1]) || hasOwn(patch, "parent") && (patch.parent ?? null) !== (before.parent ?? null) || hasOwn(patch, "timeShare") && Math.abs(patch.timeShare - before.timeShare) > EPSILON || hasOwn(patch, "remaining") && (patch.remaining ?? null) !== (before.remaining ?? null);
      if (noteEmpty) {
        if (!isCheckpoint && (status === "blocked" || status === "paused" || status === "retired") && before.status !== status) {
          pendingNoteChecks.push({ id, reasonStatus: status });
        } else if (stateFieldChanged) {
          pendingNoteChecks.push({ id, reasonStatus: null });
        }
      }
    }
    if (before && before.status === "retired" && !hasOwn(patch, "status")) {
      throw new Error(
        "Restoring a retired task requires an explicit `status` field (e.g. `pending` or `active`)."
      );
    }
    let title;
    if (hasOwn(patch, "title")) {
      const trimmed = patch.title.trim();
      if (trimmed.length === 0 || Array.from(trimmed).length > 120) {
        throw new Error(
          `Task '${id}' \`title\` must be non-empty and at most 120 characters.`
        );
      }
      title = trimmed;
    } else if (before) {
      title = before.title;
    } else {
      throw new Error(
        `New task '${id}' is missing required \`title\` field (1\u2013120 chars; \`description\` alone does not replace \`title\`).`
      );
    }
    let description;
    if (hasOwn(patch, "description")) {
      if (Array.from(patch.description).length > 320) {
        throw new Error(`Task ${id} description exceeds 320 characters.`);
      }
      description = patch.description;
    } else {
      description = before ? before.description : "";
    }
    let parent;
    if (!hasOwn(patch, "parent")) parent = before ? before.parent : null;
    else if (patch.parent === null) parent = null;
    else parent = validateId(patch.parent, "parent id");
    const timeShare = hasOwn(patch, "timeShare") ? patch.timeShare : before ? before.timeShare : 1;
    if (!Number.isFinite(timeShare) || timeShare <= 0) {
      throw new Error(`Task ${id} weight must be a positive number.`);
    }
    let remaining;
    if (status === "done") {
      if (hasOwn(patch, "remaining") && patch.remaining !== null && patch.remaining !== 0) {
        throw new Error("Done tasks have no remaining work.");
      }
      remaining = 0;
    } else if (!hasOwn(patch, "remaining")) {
      remaining = before ? before.remaining : null;
    } else {
      const r = patch.remaining;
      if (r !== null && (!Number.isFinite(r) || r < 0)) {
        throw new Error(`Task ${id} remaining must be non-negative.`);
      }
      remaining = r;
    }
    const finalDone = status === "done" ? [done[1], done[1]] : [done[0], done[1]];
    if (status === "pending" && finalDone[0] !== 0) {
      throw new Error("Pending tasks cannot have completed units.");
    }
    let note;
    if (effectiveNote != null) {
      if (Array.from(effectiveNote).length > 400) {
        throw new Error(`Task ${id} note exceeds 400 characters.`);
      }
      note = effectiveNote;
    } else {
      note = before ? before.note : "";
    }
    let details;
    if (hasOwn(patch, "details")) {
      if (Array.from(patch.details).length > 4e3) {
        throw new Error(`Task ${id} details exceed 4000 characters.`);
      }
      details = patch.details;
    } else {
      details = before ? before.details : "";
    }
    const mode = hasOwn(patch, "mode") ? patch.mode : before ? before.mode : "serial";
    if (!before) order.push(id);
    tasks.set(id, {
      id,
      parent,
      title,
      description,
      status,
      done: finalDone,
      timeShare,
      remaining,
      mode,
      note,
      details,
      priority: before ? before.priority : null,
      history: before ? before.history.map(cloneRevision) : [],
      createdAt: before ? before.createdAt : at,
      updatedAt: at
    });
  }
  if (tasks.size > limit) throw new Error(`At most ${limit} tasks per tree.`);
  for (const id of order) {
    const task = tasks.get(id);
    const ancestors = /* @__PURE__ */ new Set([task.id]);
    let curParent = task.parent;
    while (curParent != null) {
      if (ancestors.has(curParent)) {
        throw new Error(
          `Batch rejected, no tasks were modified: setting parent of '${id}' to '${curParent}' would create a cycle (a task cannot be nested under its own descendant).`
        );
      }
      ancestors.add(curParent);
      const parentTask = tasks.get(curParent);
      if (!parentTask) {
        throw new Error(
          `Batch rejected, no tasks were modified: task '${id}' references unknown parent '${curParent}'.`
        );
      }
      curParent = parentTask.parent;
    }
  }
  for (const patch of patches) {
    if (patch.status !== "retired" || patch.subtree !== true) continue;
    const targetId = patch.id.trim();
    const toRetire = [];
    for (const id of order) {
      let cur = tasks.get(id)?.parent ?? null;
      const seenChain = /* @__PURE__ */ new Set();
      while (cur != null && !seenChain.has(cur)) {
        seenChain.add(cur);
        if (cur === targetId) {
          toRetire.push(id);
          break;
        }
        cur = tasks.get(cur)?.parent ?? null;
      }
    }
    for (const rid of toRetire) {
      const task = tasks.get(rid);
      if (task) {
        task.status = "retired";
        task.updatedAt = at;
      }
    }
  }
  const patchById = /* @__PURE__ */ new Map();
  for (const patch of patches) patchById.set(patch.id.trim(), patch);
  const batchErrors = [];
  const groupIds = /* @__PURE__ */ new Set();
  for (const id of order) {
    const task = tasks.get(id);
    if (task.status === "retired") continue;
    if (task.parent != null) {
      const parentTask = tasks.get(task.parent);
      if (parentTask && parentTask.status === "retired") {
        throw new Error("Retire the subtree or move its children.");
      }
    }
    const hasActiveChildren = order.some((cid) => {
      const child = tasks.get(cid);
      return child && child.parent === id && child.status !== "retired";
    });
    if (hasActiveChildren) {
      groupIds.add(id);
      const p = patchById.get(id);
      if (p && (hasOwn(p, "done") || hasOwn(p, "remaining") || hasOwn(p, "status"))) {
        const leavesHint = descendantLeavesHint(order, tasks, id);
        batchErrors.push(
          `group '${id}' derives progress and status from its children\u2014omit status/done/remaining on '${id}' (or pass status="retired" with subtree=true to drop the branch), and update its leaves instead: ${leavesHint}.`
        );
      }
      task.done = [0, 1];
      task.remaining = null;
    }
  }
  for (const { id: nid, reasonStatus } of pendingNoteChecks) {
    const p = patchById.get(nid);
    const rejectedAsGroup = groupIds.has(nid) && p && (hasOwn(p, "done") || hasOwn(p, "remaining") || hasOwn(p, "status"));
    if (rejectedAsGroup) continue;
    if (reasonStatus != null) {
      batchErrors.push(
        `setting task '${nid}' to \`${reasonStatus}\` requires a non-empty \`note\` explaining the reason (or pass \`details\` as fallback).`
      );
    } else {
      batchErrors.push(
        `updating leaf task '${nid}' (status/done/parent/weight) requires a non-empty \`note\` field explaining what changed (or pass \`details\`, whose first sentence becomes the note).`
      );
    }
  }
  if (batchErrors.length > 0) {
    throw new Error(
      batchErrors.length === 1 ? `Batch rejected, no tasks were modified: ${batchErrors[0]}` : `Batch rejected, no tasks were modified:
- ${batchErrors.join("\n- ")}`
    );
  }
  const result = order.map((id) => tasks.get(id)).filter(Boolean);
  const measures = measureAll(result);
  for (const task of result) {
    const m = measures.get(task.id);
    if (m) task.status = m.status;
  }
  return result;
}
function snapshotTask(task, measure) {
  const status = task.status === "retired" ? "retired" : measure ? measure.status : task.status;
  const progress = measure ? measure.progress : clamp(task.done[0] / task.done[1], 0, 1);
  return {
    parent: task.parent ?? null,
    title: task.title,
    description: task.description,
    status,
    progress,
    done: [task.done[0], task.done[1]],
    weight: task.timeShare,
    note: task.note,
    priority: task.priority ?? null
  };
}
function snapshotsEqual(left, right) {
  if (!left || !right) return left === right;
  return (left.parent ?? null) === (right.parent ?? null) && left.title === right.title && left.description === right.description && left.status === right.status && left.progress === right.progress && left.done[0] === right.done[0] && left.done[1] === right.done[1] && left.weight === right.weight && left.note === right.note && (left.priority ?? null) === (right.priority ?? null);
}
function recordTaskHistory(previous, tasks, at) {
  const before = new Map(previous.map((t) => [t.id, t]));
  const oldMeasures = measureAll(previous);
  const measures = measureAll(tasks);
  return tasks.map((task) => {
    const old = before.get(task.id);
    const cur = snapshotTask(task, measures.get(task.id));
    const prior = old ? snapshotTask(old, oldMeasures.get(old.id)) : null;
    const history = old ? old.history.map(cloneRevision) : Array.isArray(task.history) ? task.history.map(cloneRevision) : [];
    const detailsChanged = task.details !== (old ? old.details : "");
    if (detailsChanged || !snapshotsEqual(prior, cur)) {
      history.push({
        parent: task.parent ?? null,
        title: task.title,
        description: task.description,
        status: cur.status,
        progress: cur.progress,
        done: [task.done[0], task.done[1]],
        weight: task.timeShare,
        note: task.note,
        details: detailsChanged ? truncateChars(task.details, 400) : "",
        priority: task.priority ?? null,
        at,
        previousProgress: prior ? prior.progress : null
      });
    }
    const out = cloneTask(task);
    out.history = history;
    return out;
  });
}
function buildTaskReceipt(tree, tasks, patches, at) {
  const beforeMap = new Map(tree.tasks.map((t) => [t.id, t]));
  const edited = new Set(patches.map((p) => p.id.trim()));
  const changes = tasks.filter((task) => {
    const prev = beforeMap.get(task.id);
    const newlyRetired = task.status === "retired" && prev?.status !== "retired";
    if (!edited.has(task.id) && !newlyRetired) return false;
    if (!prev) return true;
    return (prev.parent ?? null) !== (task.parent ?? null) || prev.title !== task.title || prev.description !== task.description || prev.status !== task.status || prev.done[0] !== task.done[0] || prev.done[1] !== task.done[1] || Math.abs(prev.timeShare - task.timeShare) > EPSILON || (prev.remaining ?? null) !== (task.remaining ?? null) || prev.mode !== task.mode || prev.note !== task.note || prev.details !== task.details;
  });
  if (changes.length === 0) return null;
  const oldMeasures = measureAll(tree.tasks);
  const measures = measureAll(tasks);
  const firstParent = changes[0].parent ?? null;
  let branch = null;
  if (firstParent != null && changes.every((t) => (t.parent ?? null) === firstParent)) {
    const parentTask = tasks.find((t) => t.id === firstParent);
    if (parentTask) branch = parentTask.title;
  }
  const items = changes.slice(0, 6).map((task) => {
    const m = measures.get(task.id);
    const om = oldMeasures.get(task.id);
    return {
      id: task.id,
      title: task.title,
      note: task.note === "" ? task.description : task.note,
      status: task.status === "retired" ? "retired" : m ? m.status : task.status,
      before: om ? om.progress : 0,
      after: m ? m.progress : clamp(task.done[0] / task.done[1], 0, 1)
    };
  });
  const receipt = {
    version: 1,
    tree: tree.id,
    title: tree.title,
    branch,
    at,
    previousAt: tree.lastTaskUpdate ?? null,
    before: oldMeasures.get(null)?.progress ?? 0,
    after: measures.get(null)?.progress ?? 0,
    total: changes.length,
    tasks: items
  };
  if (changes.length > 6) receipt.extraTaskIds = changes.slice(6).map((t) => t.id);
  return receipt;
}
function controlTargetsOverlap(left, right, trees) {
  if (!left || !right) return false;
  if (left.kind === "report" || right.kind === "report") return false;
  const lTree = left.tree;
  const lTask = left.kind === "task" ? left.task : null;
  const rTree = right.tree;
  const rTask = right.kind === "task" ? right.task : null;
  if (lTree !== rTree) return false;
  if (lTask == null || rTask == null) return true;
  const tree = trees.find((t) => t.id === lTree);
  if (!tree) return false;
  const contains = (parent, child) => {
    const seen = /* @__PURE__ */ new Set();
    let cur = child;
    while (cur != null) {
      if (seen.has(cur)) return false;
      seen.add(cur);
      if (cur === parent) return true;
      cur = tree.tasks.find((t) => t.id === cur)?.parent ?? null;
    }
    return false;
  };
  return contains(lTask, rTask) || contains(rTask, lTask);
}
function pendingControlExists(annotations, target, trees, now) {
  return annotations.some(
    (item) => item.control != null && item.control.outcome == null && now - item.createdAt < CONTROL_WAIT_MS && controlTargetsOverlap(item.target, target, trees)
  );
}
function scopedLeaves(tree, target) {
  if (target.kind === "report") return null;
  const ids = /* @__PURE__ */ new Set();
  if (target.kind === "task") {
    const exists = tree.tasks.some(
      (t) => t.id === target.task && t.status !== "retired"
    );
    if (!exists) return null;
    ids.add(target.task);
  }
  if (target.kind === "task") {
    for (; ; ) {
      const prevSize = ids.size;
      for (const task of tree.tasks) {
        if (task.parent != null && ids.has(task.parent)) ids.add(task.id);
      }
      if (ids.size === prevSize) break;
    }
  }
  const parents = new Set(
    tree.tasks.filter((t) => t.status !== "retired" && t.parent != null).map((t) => t.parent)
  );
  return tree.tasks.filter(
    (t) => t.status !== "retired" && !parents.has(t.id) && (target.kind === "tree" || ids.has(t.id))
  );
}
function reconcileControl(annotation, trees, at) {
  const control = annotation.control;
  if (!control) return cloneAnnotation(annotation);
  if (annotation.target.kind === "report") return cloneAnnotation(annotation);
  if (control.outcome && control.outcome.status !== "answered") {
    return cloneAnnotation(annotation);
  }
  const treeId = annotation.target.tree;
  const tree = trees.find((t) => t.id === treeId);
  const leaves = tree ? scopedLeaves(tree, annotation.target) : null;
  let nextStatus;
  if (leaves == null || leaves.length === 0) {
    nextStatus = "unavailable";
  } else {
    const unfinished = leaves.filter((t) => t.status !== "done");
    if (unfinished.length === 0) {
      nextStatus = "completed";
    } else if (control.action === "pause") {
      nextStatus = unfinished.every((t) => t.status === "paused" || t.status === "blocked") ? "applied" : null;
    } else if (control.action === "resume") {
      nextStatus = unfinished.some((t) => t.status === "active") ? "applied" : null;
    } else {
      nextStatus = null;
    }
  }
  if (nextStatus == null) return cloneAnnotation(annotation);
  const out = cloneAnnotation(annotation);
  if (out.control) {
    out.control.outcome = {
      status: nextStatus,
      at: Math.max(annotation.createdAt, at)
    };
  }
  return out;
}
function readableTreeJson(tree) {
  const measures = measureAll(tree.tasks);
  const prios = prioritiesOf(tree.tasks);
  const overall = measures.get(null);
  const tasks = tree.tasks.map((task) => {
    const isGroup = tree.tasks.some(
      (c) => c.parent === task.id && c.status !== "retired"
    );
    const m = measures.get(task.id);
    const status = m ? m.status : task.status;
    const progress = m ? m.progress : task.status === "done" ? 1 : task.done[0] / task.done[1];
    const effPrio = prios.get(task.id) ?? null;
    const obj = {
      id: task.id,
      parent: task.parent ?? null,
      title: task.title,
      description: task.description,
      note: task.note,
      details: task.details,
      weight: task.timeShare,
      priority: task.priority ?? null,
      effectivePriority: effPrio,
      kind: isGroup ? "group" : "leaf",
      status,
      progress
    };
    if (!isGroup) obj.done = [task.done[0], task.done[1]];
    return obj;
  });
  return {
    id: tree.id,
    title: tree.title,
    description: tree.description,
    progress: overall ? { progress: overall.progress, status: overall.status } : null,
    tasks
  };
}
function mergeRanges(ranges) {
  const sorted = ranges.map((r) => [r[0], r[1]]);
  sorted.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of sorted) {
    if (end <= start) continue;
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
      continue;
    }
    out.push([start, end]);
  }
  return out;
}
function activeRanges(activity, start, end) {
  const all = activity.ranges.map((r) => [r[0], r[1]]);
  if (activity.open != null) all.push([activity.open, end]);
  const clipped = all.map(([a, b]) => [Math.max(a, start), Math.min(b, end)]).filter(([a, b]) => b > a);
  return mergeRanges(clipped);
}
function retainActivity(activity, time, coveredUntil, baseSaved) {
  const start = Math.max(activity.start, time - HISTORY_MS);
  let olderWorkMs = baseSaved ? 0 : activity.olderWorkMs;
  const ranges = [];
  for (const [from, to] of activity.ranges) {
    const clippedOlder = Math.min(to, start) - Math.max(from, coveredUntil);
    if (clippedOlder > 0) olderWorkMs += clippedOlder;
    if (to > start) ranges.push([Math.max(from, start), to]);
  }
  return {
    start,
    olderWorkMs,
    ranges,
    open: activity.open ?? null
  };
}
function reportPeriods(intervalMs, rollupFactors) {
  const periods = [intervalMs];
  let current = intervalMs;
  for (const factor of rollupFactors) {
    current = Math.round(current * factor);
    periods.push(current);
  }
  return periods;
}
function isCompactCjkChar(ch) {
  const c = ch.codePointAt(0);
  return c >= 19968 && c <= 40959 || c >= 13312 && c <= 19903 || c >= 12352 && c <= 12447 || c >= 12448 && c <= 12543;
}
function parseSummary(text, language = null) {
  const trimmed = String(text ?? "").trim();
  let stripped = trimmed;
  const afterPrefix = trimmed.startsWith("```json") ? trimmed.slice(7).trimStart() : trimmed.startsWith("```") ? trimmed.slice(3).trimStart() : null;
  if (afterPrefix != null && afterPrefix.endsWith("```")) {
    stripped = afterPrefix.slice(0, -3).trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    throw new Error(`Invalid report JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject2(parsed)) throw new Error("Invalid report JSON: expected an object");
  const progress = parsed.progress;
  if (!Array.isArray(progress) || progress.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `progress` must be an array of strings");
  }
  const uncertainties = parsed.uncertainties ?? [];
  if (!Array.isArray(uncertainties) || uncertainties.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `uncertainties` must be an array of strings");
  }
  const userActions = parsed.userActions ?? [];
  if (!Array.isArray(userActions) || userActions.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `userActions` must be an array of strings");
  }
  if (progress.length === 0 || progress.length > 4) {
    throw new Error("Report progress must have 1\u20134 items.");
  }
  if (uncertainties.length > 2) {
    throw new Error("Report uncertainties must have at most 2 items.");
  }
  if (userActions.length > 2) {
    throw new Error("Report userActions must have at most 2 items.");
  }
  const compact = language === "zh-CN" || language === "ja";
  const validateLines = (lines, name) => {
    for (const item of lines) {
      const t = item.trim();
      if (t.length === 0) throw new Error(`${name} items cannot be empty.`);
      if (t.includes("\n") || t.includes("`")) {
        throw new Error(`${name} items must be plain text without newlines or code.`);
      }
      const len = Array.from(t).length;
      const maxLen = compact ? 160 : 320;
      if (len > maxLen) throw new Error(`${name} item exceeds ${maxLen} characters.`);
      if (language == null && len > 160) {
        const cjkCount = Array.from(t).filter(isCompactCjkChar).length;
        if (cjkCount * 2 > len) {
          throw new Error("Use at most 160 characters for Chinese or Japanese.");
        }
      }
    }
  };
  validateLines(progress, "progress");
  validateLines(uncertainties, "uncertainties");
  validateLines(userActions, "userActions");
  return {
    progress: progress.map((s) => s.trim()),
    uncertainties: uncertainties.map((s) => s.trim()),
    userActions: userActions.map((s) => s.trim())
  };
}
function restoreCheckpointFromString(text, treeId, now) {
  if (Buffer.byteLength(String(text ?? ""), "utf8") > CHECKPOINT_BYTES) {
    throw new Error("Timeline checkpoint exceeds 2 MiB.");
  }
  let input;
  try {
    input = JSON.parse(String(text ?? ""));
  } catch (error) {
    throw new Error(
      `Invalid Timeline checkpoint: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!isPlainObject2(input)) {
    throw new Error("Invalid Timeline checkpoint: expected an object");
  }
  if (input.format !== "dsh-timeline-tree" || input.version !== 1) {
    throw new Error("Unsupported Timeline checkpoint format or version.");
  }
  if (typeof input.title !== "string") {
    throw new Error("Invalid Timeline checkpoint: missing `title`");
  }
  const title = input.title.trim();
  if (title.length === 0 || Array.from(title).length > 120) {
    throw new Error("Invalid Timeline checkpoint title.");
  }
  if (!Array.isArray(input.tasks)) {
    throw new Error("Invalid Timeline checkpoint: missing `tasks`");
  }
  if (input.tasks.length > 1e3) {
    throw new Error("Timeline checkpoint exceeds 1000 tasks.");
  }
  const meta = /* @__PURE__ */ new Map();
  const patches = [];
  for (let i = 0; i < input.tasks.length; i++) {
    const t = input.tasks[i];
    if (!isPlainObject2(t)) throw new Error("Invalid Timeline checkpoint task.");
    if (typeof t.id !== "string") {
      throw new Error("Invalid Timeline checkpoint: task id must be a string");
    }
    if (typeof t.title !== "string") {
      throw new Error("Invalid Timeline checkpoint: task title must be a string");
    }
    const tid = validateId(t.id, "task id");
    if (t.parent != null && typeof t.parent !== "string") {
      throw new Error("Invalid Timeline checkpoint: task parent must be a string");
    }
    if (t.description != null && typeof t.description !== "string") {
      throw new Error("Invalid Timeline checkpoint: task description must be a string");
    }
    if (t.status != null && !TASK_STATUSES.includes(t.status)) {
      throw new Error("Invalid Timeline checkpoint: unknown task status");
    }
    if (t.priority != null && !PRIORITIES.includes(t.priority)) {
      throw new Error("Invalid Timeline checkpoint: unknown task priority");
    }
    if (t.done != null && (!Array.isArray(t.done) || t.done.length !== 2 || typeof t.done[0] !== "number" || typeof t.done[1] !== "number" || !Number.isFinite(t.done[0]) || !Number.isFinite(t.done[1]))) {
      throw new Error("Invalid Timeline checkpoint: task done must be [completed, total]");
    }
    if (t.weight != null && (typeof t.weight !== "number" || !Number.isFinite(t.weight))) {
      throw new Error("Invalid Timeline checkpoint: task weight must be a number");
    }
    for (const field of ["note", "details"]) {
      if (t[field] != null && typeof t[field] !== "string") {
        throw new Error(`Invalid Timeline checkpoint: task ${field} must be a string`);
      }
    }
    if (t.history != null && !Array.isArray(t.history)) {
      throw new Error("Invalid Timeline checkpoint: task history must be an array");
    }
    meta.set(tid, {
      priority: t.priority ?? null,
      history: Array.isArray(t.history) ? t.history.map(cloneRevision) : []
    });
    const patch = {
      id: t.id,
      title: t.title
    };
    if (typeof t.parent === "string") patch.parent = t.parent;
    if (typeof t.description === "string") patch.description = t.description;
    if (t.status != null) patch.status = t.status;
    if (Array.isArray(t.done)) patch.done = [t.done[0], t.done[1]];
    if (typeof t.weight === "number") patch.timeShare = t.weight;
    if (typeof t.note === "string") patch.note = t.note;
    if (typeof t.details === "string") patch.details = t.details;
    patches.push(patch);
  }
  const baseTasks = patches.length === 0 ? [] : patchTasks([], patches, 0, 1e3, true).map((task) => {
    const info = meta.get(task.id);
    if (info) {
      task.priority = info.priority;
      task.history = info.history;
    }
    return task;
  });
  const taskIds = new Set(baseTasks.map((t) => t.id));
  const parents = new Set(
    baseTasks.filter((t) => t.status !== "retired").map((t) => t.parent).filter((p) => p != null)
  );
  const activeLeaves = baseTasks.filter(
    (t) => !parents.has(t.id) && t.status === "active"
  );
  const resumeIds = activeLeaves.map((t) => t.id);
  const paused = activeLeaves.length === 0 ? baseTasks : patchTasks(
    baseTasks,
    activeLeaves.map((t) => ({
      id: t.id,
      status: "paused",
      note: t.note === "" ? "Imported checkpoint; awaiting continuation." : t.note
    })),
    now,
    1e3,
    false
  );
  const restoredTasks = recordTaskHistory(baseTasks, paused, now).map((task) => {
    task.createdAt = now;
    task.updatedAt = now;
    return task;
  });
  const annotations = [];
  if (input.discussions != null) {
    if (!Array.isArray(input.discussions)) {
      throw new Error("Invalid Timeline checkpoint: `discussions` must be an array");
    }
    for (const disc of input.discussions.slice(0, 1e4)) {
      if (!isPlainObject2(disc) || typeof disc.text !== "string") {
        throw new Error("Invalid Timeline checkpoint discussion text.");
      }
      const dText = disc.text.trim();
      if (dText.length === 0 || Array.from(dText).length > 4e3) {
        throw new Error("Invalid Timeline checkpoint discussion text.");
      }
      let target;
      if (disc.task != null) {
        if (typeof disc.task !== "string") {
          throw new Error("Invalid Timeline checkpoint discussion task.");
        }
        const tid = disc.task.trim();
        if (!taskIds.has(tid)) {
          throw new Error("Timeline checkpoint discussion refers to an unknown task.");
        }
        target = { kind: "task", tree: treeId, task: tid };
      } else {
        target = { kind: "tree", tree: treeId };
      }
      let reply = null;
      if (disc.reply != null) {
        if (!isPlainObject2(disc.reply) || typeof disc.reply.text !== "string") {
          throw new Error("Invalid Timeline checkpoint reply text.");
        }
        const rt = disc.reply.text.trim();
        if (rt.length === 0 || Array.from(rt).length > 4e3) {
          throw new Error("Invalid Timeline checkpoint reply text.");
        }
        reply = {
          text: rt,
          createdAt: typeof disc.reply.createdAt === "number" ? disc.reply.createdAt : now
        };
      }
      annotations.push({
        id: newId("note", null),
        target,
        text: dText,
        createdAt: typeof disc.createdAt === "number" ? disc.createdAt : now,
        reply
      });
    }
  }
  const elapsed = Math.max(
    0,
    typeof input.elapsedMs === "number" && Number.isFinite(input.elapsedMs) ? Math.trunc(input.elapsedMs) : 0
  );
  const description = typeof input.description === "string" ? truncateChars(input.description.trim(), 320) : "";
  const tree = {
    id: treeId,
    title,
    description,
    tasks: restoredTasks,
    createdAt: Math.max(0, now - elapsed)
  };
  return { tree, annotations, resumeIds };
}
function createTimelineState(sessionId, createdAt) {
  return {
    sessionId,
    createdAtMs: createdAt,
    hasTurn: false,
    toolCount: 0,
    covered: 0,
    lastReportEnd: createdAt,
    activity: {
      start: createdAt,
      olderWorkMs: 0,
      ranges: [],
      open: null
    },
    view: {
      trees: [],
      annotations: [],
      activeTreeId: null,
      reports: [],
      error: null
    }
  };
}
function applyMessage(state, message, at) {
  if (!message || typeof message !== "object") return;
  if (message.role === "user") {
    state.hasTurn = true;
    if (state.activity.open == null) state.activity.open = at;
    return;
  }
  if (message.role === "assistant") {
    const content = Array.isArray(message.content) ? message.content : [];
    const toolCalls = content.filter((part) => part && part.type === "toolCall").length;
    state.toolCount += toolCalls;
    if (toolCalls === 0 && state.activity.open != null) {
      const open = state.activity.open;
      state.activity.open = null;
      state.activity.ranges = mergeRanges([
        ...state.activity.ranges,
        [open, Math.max(at, open + 1)]
      ]);
      state.activity = retainActivity(
        state.activity,
        at,
        state.lastReportEnd,
        false
      );
    }
  }
}
function applyTree(state, incoming) {
  const treeId = incoming.id;
  const at = incoming.tasks.reduce(
    (max, task) => Math.max(max, task.updatedAt),
    incoming.createdAt
  );
  const pos = state.view.trees.findIndex((t) => t.id === incoming.id);
  const next = cloneTree(incoming);
  if (pos >= 0) {
    const prevTasks = state.view.trees[pos].tasks;
    next.tasks = recordTaskHistory(prevTasks, next.tasks, at);
    state.view.trees[pos] = next;
  } else {
    next.tasks = recordTaskHistory([], next.tasks, at);
    state.view.trees.push(next);
  }
  state.view.activeTreeId = treeId;
  for (let i = 0; i < state.view.annotations.length; i++) {
    const item = state.view.annotations[i];
    const matches = item.target.kind !== "report" && item.target.tree === treeId;
    if (matches) {
      state.view.annotations[i] = reconcileControl(item, state.view.trees, at);
    }
  }
}
function applyTimelineEvent(state, type, data, at = Date.now()) {
  const view = state.view;
  if (!data || typeof data !== "object") return;
  switch (type) {
    case "timeline_tree_update": {
      if (data.tree) applyTree(state, data.tree);
      return;
    }
    case "timeline_select": {
      if (view.trees.some((t) => t.id === data.treeId)) {
        view.activeTreeId = data.treeId;
      }
      return;
    }
    case "timeline_remove": {
      const idx = view.trees.findIndex((t) => t.id === data.treeId);
      if (idx >= 0) {
        view.trees.splice(idx, 1);
        if (view.activeTreeId === data.treeId) {
          const next = view.trees[idx] ?? view.trees[view.trees.length - 1] ?? null;
          view.activeTreeId = next ? next.id : null;
        }
        view.annotations = view.annotations.filter(
          (note) => note.target.kind === "report" ? true : note.target.tree !== data.treeId
        );
      }
      return;
    }
    case "timeline_import": {
      if (!data.tree) return;
      const annotations = Array.isArray(data.annotations) ? data.annotations : [];
      if (view.annotations.length + annotations.length > MAX_ANNOTATIONS) return;
      const existingIds = new Set(view.annotations.map((a) => a.id));
      const valid = annotations.every((a) => {
        if (existingIds.has(a.id) || a.control != null) return false;
        const target = a.target;
        if (!target) return false;
        if (target.kind === "tree") return target.tree === data.tree.id;
        if (target.kind === "task") {
          return target.tree === data.tree.id && Array.isArray(data.tree.tasks) && data.tree.tasks.some((t) => t.id === target.task);
        }
        return false;
      });
      if (!valid) return;
      if (!view.trees.some((t) => t.id === data.tree.id)) {
        applyTree(state, data.tree);
      } else {
        view.activeTreeId = data.tree.id;
      }
      for (const a of annotations) view.annotations.push(cloneAnnotation(a));
      return;
    }
    case "timeline_annotation_add": {
      const annotation = data.annotation;
      if (!annotation) return;
      const target = normalizeTarget(annotation.target);
      let targetExists;
      if (target.kind === "report") {
        targetExists = view.reports.some((r) => r.id === target.report);
      } else if (target.kind === "tree") {
        targetExists = view.trees.some((t) => t.id === target.tree);
      } else {
        targetExists = view.trees.some(
          (t) => t.id === target.tree && t.tasks.some(
            (tk) => tk.id === target.task && tk.status !== "retired"
          )
        );
      }
      if (targetExists && view.annotations.length < MAX_ANNOTATIONS && !view.annotations.some((a) => a.id === annotation.id)) {
        const normalized = cloneAnnotation({ ...annotation, target });
        const reconciled = reconcileControl(
          normalized,
          view.trees,
          normalized.createdAt
        );
        for (const item of view.annotations) {
          if (reconciled.control != null && item.control != null && (item.control.outcome == null || item.control.outcome.status === "answered") && controlTargetsOverlap(item.target, reconciled.target, view.trees)) {
            item.control.outcome = {
              status: "superseded",
              at: reconciled.createdAt
            };
          }
        }
        view.annotations.push(reconciled);
      }
      return;
    }
    case "timeline_annotation_delivery": {
      const note = view.annotations.find((a) => a.id === data.annotationId);
      if (note && note.control && note.control.delivery === "sending") {
        note.control.delivery = data.delivery;
      }
      return;
    }
    case "timeline_annotation_reply": {
      const idx = view.annotations.findIndex((a) => a.id === data.annotationId);
      if (idx < 0) return;
      if (view.annotations[idx].reply != null) return;
      const updated = cloneAnnotation(view.annotations[idx]);
      updated.reply = {
        text: data.text,
        createdAt: data.createdAt
      };
      if (updated.control && updated.control.outcome == null) {
        updated.control.outcome = {
          status: "answered",
          at: data.createdAt
        };
      }
      view.annotations[idx] = reconcileControl(updated, view.trees, data.createdAt);
      return;
    }
    case "timeline_priority": {
      const tree = view.trees.find((t) => t.id === data.treeId);
      if (!tree) return;
      if (!tree.tasks.some(
        (t) => t.id === data.taskId && t.status !== "retired"
      )) {
        return;
      }
      const prev = tree.tasks.map(cloneTask);
      const next = prev.map((t) => {
        if (t.id !== data.taskId) return t;
        return {
          ...t,
          priority: data.priority ?? null,
          updatedAt: data.createdAt
        };
      });
      tree.tasks = recordTaskHistory(prev, next, data.createdAt);
      return;
    }
    case "timeline_report": {
      const report = data.report;
      if (!report) return;
      if (!(report.end >= report.start)) return;
      const newestEnd = Math.max(state.lastReportEnd, report.end);
      const cutoff = newestEnd - HISTORY_MS;
      if (report.level === 0) {
        state.lastReportEnd = newestEnd;
        state.covered = Math.max(
          state.covered,
          Math.min(state.toolCount, report.covered ?? 0)
        );
      }
      view.reports = view.reports.filter(
        (r) => r.id !== report.id && r.end >= cutoff
      );
      view.reports.push(cloneReport(report));
      const limit = 5 * (HISTORY_MS / MINUTE_MS);
      if (view.reports.length > limit) {
        view.reports.splice(0, view.reports.length - limit);
      }
      state.activity = retainActivity(
        state.activity,
        newestEnd,
        state.lastReportEnd,
        report.level === 0 && report.end >= state.activity.start
      );
      view.error = null;
      const validReportIds = new Set(view.reports.map((r) => r.id));
      view.annotations = view.annotations.filter(
        (a) => a.target.kind !== "report" || validReportIds.has(a.target.report)
      );
      return;
    }
    case "timeline_failure": {
      view.error = data.message ?? null;
      return;
    }
    default:
      return;
  }
}
function applySnapshot(state, data) {
  if (!data || typeof data !== "object") return;
  if (data.view) state.view = cloneView(data.view);
  const meta = data.meta;
  if (meta && typeof meta === "object") {
    if (typeof meta.createdAtMs === "number") state.createdAtMs = meta.createdAtMs;
    if (typeof meta.hasTurn === "boolean") state.hasTurn = meta.hasTurn;
    if (typeof meta.toolCount === "number") state.toolCount = meta.toolCount;
    if (typeof meta.covered === "number") state.covered = meta.covered;
    if (typeof meta.lastReportEnd === "number") state.lastReportEnd = meta.lastReportEnd;
    if (meta.activity && typeof meta.activity === "object") {
      state.activity = {
        start: typeof meta.activity.start === "number" ? meta.activity.start : state.activity.start,
        olderWorkMs: typeof meta.activity.olderWorkMs === "number" ? meta.activity.olderWorkMs : 0,
        ranges: Array.isArray(meta.activity.ranges) ? meta.activity.ranges.map((r) => [r[0], r[1]]) : [],
        open: meta.activity.open ?? null
      };
    }
  }
}

// plugins/timeline/src/settings.mjs
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}
function normalizeLevelPrompts(value, tolerant) {
  if (!Array.isArray(value)) return tolerant ? [] : null;
  if (value.length > 16) return tolerant ? value.slice(0, 16).filter((v) => typeof v === "string") : null;
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || Array.from(item).length > 16e3) {
      if (tolerant) continue;
      return null;
    }
    out.push(item);
  }
  return out;
}
function normalizeRollupFactors(value, tolerant) {
  if (!Array.isArray(value)) return tolerant ? [...DEFAULT_SETTINGS.rollupFactors] : null;
  if (value.length === 0) {
    return tolerant ? [...DEFAULT_SETTINGS.rollupFactors] : [...DEFAULT_SETTINGS.rollupFactors];
  }
  if (value.length > 4) {
    if (!tolerant) return null;
    value = value.slice(0, 4);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item) || item <= 1) {
      if (tolerant) return [...DEFAULT_SETTINGS.rollupFactors];
      return null;
    }
    out.push(item);
  }
  return out;
}
function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject3(raw)) return base;
  if (typeof raw.enabled === "boolean") base.enabled = raw.enabled;
  if (typeof raw.reportsEnabled === "boolean") base.reportsEnabled = raw.reportsEnabled;
  base.intervalMs = clampInt(raw.intervalMs, 6e4, 864e5, base.intervalMs);
  base.rollupFactors = normalizeRollupFactors(raw.rollupFactors, true);
  if (typeof raw.language === "string" && TIMELINE_LANGUAGES.includes(raw.language)) {
    base.language = raw.language;
  }
  base.progressDecimals = clampInt(raw.progressDecimals, 0, 3, base.progressDecimals);
  if (typeof raw.segmentedProgress === "boolean") base.segmentedProgress = raw.segmentedProgress;
  base.reminderIterations = clampInt(raw.reminderIterations, 1, 1e5, base.reminderIterations);
  if (typeof raw.taskPrompt === "string" && raw.taskPrompt.trim().length > 0) {
    base.taskPrompt = raw.taskPrompt;
  }
  if (typeof raw.summaryPrompt === "string" && raw.summaryPrompt.trim().length > 0) {
    base.summaryPrompt = raw.summaryPrompt;
  }
  base.levelPrompts = normalizeLevelPrompts(raw.levelPrompts, true) ?? [];
  base.reportMaxTokens = clampInt(raw.reportMaxTokens, 256, 32768, base.reportMaxTokens);
  return base;
}
function invalid(field, detail) {
  return new Error(`Invalid Timeline setting \`${field}\`: ${detail}`);
}
function validateStrictField(field, value) {
  switch (field) {
    case "enabled":
    case "reportsEnabled":
    case "segmentedProgress":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    case "intervalMs": {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer number of milliseconds.");
      }
      if (value < 6e4 || value > 864e5) {
        throw invalid(field, "must be between 60000 and 86400000.");
      }
      return value;
    }
    case "rollupFactors": {
      const factors = normalizeRollupFactors(value, false);
      if (!factors) throw invalid(field, "must be an array of at most 4 numbers greater than 1.");
      return factors;
    }
    case "language":
      if (typeof value !== "string" || !TIMELINE_LANGUAGES.includes(value)) {
        throw invalid(field, `must be one of ${TIMELINE_LANGUAGES.join(", ")}.`);
      }
      return value;
    case "progressDecimals":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 3) {
        throw invalid(field, "must be an integer between 0 and 3.");
      }
      return value;
    case "reminderIterations":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1e5) {
        throw invalid(field, "must be an integer between 1 and 100000.");
      }
      return value;
    case "taskPrompt":
    case "summaryPrompt": {
      if (typeof value !== "string") throw invalid(field, "must be a string.");
      if (Array.from(value).length > 16e3) throw invalid(field, "must be at most 16000 characters.");
      return value.trim().length === 0 ? DEFAULT_SETTINGS[field] : value;
    }
    case "levelPrompts": {
      const prompts = normalizeLevelPrompts(value, false);
      if (!prompts) throw invalid(field, "must be an array of strings.");
      return prompts;
    }
    case "reportMaxTokens":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 256 || value > 32768) {
        throw invalid(field, "must be an integer between 256 and 32768.");
      }
      return value;
    default:
      return value;
  }
}
function mergeSettingsPatch(current, patch) {
  if (!isPlainObject3(patch)) throw new Error("settings must be an object.");
  let next = normalizeStoredSettings(current);
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null) {
      next[key] = Array.isArray(DEFAULT_SETTINGS[key]) ? [...DEFAULT_SETTINGS[key]] : DEFAULT_SETTINGS[key];
      continue;
    }
    next[key] = validateStrictField(key, value);
  }
  next = normalizeStoredSettings(next);
  if (Object.hasOwn(patch, "intervalMs") || Object.hasOwn(patch, "rollupFactors")) {
    const periods = reportPeriodsSafe(next);
    if (!validReportPeriodsSafe(periods)) {
      throw new Error(
        "Invalid Timeline setting `intervalMs`/`rollupFactors`: report periods must be increasing, between 1 minute and 7 days."
      );
    }
  }
  return next;
}
function reportPeriodsSafe(settings) {
  const interval = effectiveIntervalMs(settings);
  const factors = effectiveRollupFactors(settings);
  const periods = [interval];
  let current = interval;
  for (const factor of factors) {
    current = Math.round(current * factor);
    periods.push(current);
  }
  return periods;
}
function validReportPeriodsSafe(periods) {
  if (!periods || periods.length === 0) return false;
  const base = periods[0];
  if (base > 864e5 || periods.length > 5) return false;
  for (let i = 0; i < periods.length; i++) {
    const prev = i === 0 ? 0 : periods[i - 1];
    const p = periods[i];
    if (!Number.isFinite(p) || p < 6e4 || p > 7 * 24 * 60 * 6e4 || p <= prev) return false;
  }
  return true;
}

// plugins/timeline/src/runtime.mjs
var PLUGIN_ID = "pragent.timeline";
var TIMELINE_EVENT_TYPES = /* @__PURE__ */ new Set([
  "timeline_tree_update",
  "timeline_select",
  "timeline_remove",
  "timeline_import",
  "timeline_annotation_add",
  "timeline_annotation_delivery",
  "timeline_annotation_reply",
  "timeline_priority",
  "timeline_report",
  "timeline_failure"
]);
var KEY_SNAPSHOT = "snapshot";
var KEY_MIGRATION_MARKER = "legacy_migration";
var MAX_PLUGIN_DATA_BYTES = 1024 * 1024;
var DEFAULT_HOST_CALL_TIMEOUT_MS = 5e3;
var REPORT_HOST_CALL_TIMEOUT_MS = 3e4;
function callWithTimeout(run, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`host request \`${method}\` timed out`));
    }, timeoutMs);
    let pending;
    try {
      pending = Promise.resolve(run());
    } catch (error) {
      finish(reject, error);
      return;
    }
    pending.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error)
    );
  });
}
function wrapHostWithTimeouts(host, timeoutMs) {
  const wrap = (group, method) => (...args) => callWithTimeout(
    () => host[group][method](...args),
    `${group}/${method}`,
    timeoutMs
  );
  return {
    ...host,
    session: {
      ...host.session,
      info: wrap("session", "info"),
      messages: wrap("session", "messages"),
      entries: wrap("session", "entries"),
      pluginLog: wrap("session", "pluginLog"),
      pluginAppend: wrap("session", "pluginAppend"),
      enqueue: wrap("session", "enqueue")
    },
    sessions: {
      ...host.sessions,
      loaded: wrap("sessions", "loaded")
    },
    llm: host.llm,
    ui: {
      ...host.ui,
      publish: wrap("ui", "publish")
    },
    settings: {
      ...host.settings,
      get: wrap("settings", "get"),
      set: wrap("settings", "set")
    },
    workspace: {
      ...host.workspace,
      readText: wrap("workspace", "readText")
    }
  };
}
function isPlainObject4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOwn2(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function timestampMsOf(entry, fallback) {
  if (entry && typeof entry.timestampMs === "number" && Number.isFinite(entry.timestampMs)) {
    return entry.timestampMs;
  }
  if (entry && typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}
function insertEventByTimestamp(events, event) {
  if (events.length === 0) {
    events.push(event);
    return;
  }
  const last = events[events.length - 1];
  if (event.timestampMs >= last.timestampMs) {
    events.push(event);
    return;
  }
  let idx = events.length - 1;
  while (idx >= 0 && events[idx].timestampMs > event.timestampMs) idx--;
  events.splice(idx + 1, 0, event);
}
function legacyTypeOf(payload) {
  if (!isPlainObject4(payload) || typeof payload.type !== "string") return null;
  return payload.type.startsWith("timeline_") ? payload.type : null;
}
function buildSessionEvents(entries, pluginEntries, createdAtMs) {
  const events = [];
  const seenEntryIds = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (!isPlainObject4(entry)) continue;
    const payload = entry.payload;
    if (!isPlainObject4(payload)) continue;
    const at = timestampMsOf(entry, createdAtMs);
    const entryId = typeof entry.entryId === "string" ? entry.entryId : void 0;
    if (payload.type === "plugin_data") {
      if (entryId) seenEntryIds.add(entryId);
      if (payload.pluginId !== PLUGIN_ID) continue;
      events.push({
        kind: "plugin",
        key: typeof payload.key === "string" ? payload.key : "",
        data: payload.data,
        timestampMs: at
      });
      continue;
    }
    const legacyType = legacyTypeOf(payload);
    if (legacyType) {
      if (entryId) seenEntryIds.add(entryId);
      events.push({
        kind: "legacy",
        type: legacyType,
        data: payload,
        timestampMs: at
      });
      continue;
    }
    if (payload.type === "message" || payload.type === "subagent_message") {
      if (entryId) seenEntryIds.add(entryId);
      events.push({
        kind: "message",
        message: payload.message,
        timestampMs: at
      });
    }
  }
  for (const entry of pluginEntries) {
    if (!isPlainObject4(entry)) continue;
    const entryId = typeof entry.entryId === "string" ? entry.entryId : void 0;
    if (entryId && seenEntryIds.has(entryId)) continue;
    insertEventByTimestamp(events, {
      kind: "plugin",
      key: typeof entry.key === "string" ? entry.key : "",
      data: entry.data,
      timestampMs: timestampMsOf(entry, createdAtMs)
    });
  }
  return events;
}
function replayEvents(sessionId, createdAtMs, events) {
  const hasMarker = events.some(
    (ev) => ev.kind === "plugin" && ev.key === KEY_MIGRATION_MARKER
  );
  const hasLegacy = events.some((ev) => ev.kind === "legacy");
  const hasPluginTimeline = events.some(
    (ev) => ev.kind === "plugin" && (ev.key === KEY_SNAPSHOT || TIMELINE_EVENT_TYPES.has(ev.key))
  );
  const state = createTimelineState(sessionId, createdAtMs);
  for (const ev of events) {
    if (ev.kind === "message") {
      applyMessage(state, ev.message, ev.timestampMs);
    } else if (ev.kind === "legacy") {
      if (!hasMarker) {
        applyTimelineEvent(state, ev.type, ev.data, ev.timestampMs);
      }
    } else if (ev.kind === "plugin") {
      if (ev.key === KEY_SNAPSHOT) {
        applySnapshot(state, ev.data);
      } else if (ev.key === KEY_MIGRATION_MARKER) {
      } else if (TIMELINE_EVENT_TYPES.has(ev.key)) {
        applyTimelineEvent(state, ev.key, ev.data, ev.timestampMs);
      }
    }
  }
  return { state, hasLegacy, hasMarker, hasPluginTimeline };
}
function replayPluginEntries(sessionId, pluginEntries, createdAtMs) {
  return replayEvents(
    sessionId,
    createdAtMs,
    buildSessionEvents([], pluginEntries, createdAtMs)
  );
}
function createRuntime(rawHost, loggers = {}, options = {}) {
  const timeoutMs = typeof options.hostCallTimeoutMs === "number" && options.hostCallTimeoutMs > 0 ? options.hostCallTimeoutMs : DEFAULT_HOST_CALL_TIMEOUT_MS;
  const reportTimeoutMs = typeof options.reportHostCallTimeoutMs === "number" && options.reportHostCallTimeoutMs > 0 ? options.reportHostCallTimeoutMs : REPORT_HOST_CALL_TIMEOUT_MS;
  const host = wrapHostWithTimeouts(rawHost, timeoutMs);
  const reportHost = reportTimeoutMs === timeoutMs ? host : wrapHostWithTimeouts(rawHost, reportTimeoutMs);
  const log = loggers.log ?? (() => {
  });
  const warn = loggers.warn ?? (() => {
  });
  const errorLog = loggers.error ?? (() => {
  });
  const states = /* @__PURE__ */ new Map();
  const lockChains = /* @__PURE__ */ new Map();
  const staleSteps = /* @__PURE__ */ new Map();
  const reportRetry = /* @__PURE__ */ new Map();
  let settingsCache = null;
  let lastFocusNonce = 0;
  async function withLock(key, fn) {
    const prev = lockChains.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {
    }).then(() => gate);
    lockChains.set(key, tail);
    await prev.catch(() => {
    });
    try {
      return await fn();
    } finally {
      release();
      if (lockChains.get(key) === tail) lockChains.delete(key);
    }
  }
  function withSessionLock(sessionId, fn) {
    return withLock(`session:${sessionId}`, fn);
  }
  async function loadStateFromHost(sessionId, options2 = {}) {
    const readHost = options2.includeSession === true ? reportHost : host;
    const info = await readHost.session.info(sessionId);
    const createdAtMs = typeof info?.createdAtMs === "number" && Number.isFinite(info.createdAtMs) ? info.createdAtMs : (() => {
      const parsed = typeof info?.createdAt === "string" ? Date.parse(info.createdAt) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    })();
    let pluginEntries = [];
    try {
      const res = await readHost.session.pluginLog(sessionId);
      if (Array.isArray(res?.entries)) pluginEntries = res.entries;
    } catch (error) {
      warn("failed to read plugin log:", error instanceof Error ? error.message : error);
    }
    const pluginReplayed = replayPluginEntries(sessionId, pluginEntries, createdAtMs);
    if (!options2.includeSession && pluginReplayed.hasPluginTimeline && pluginReplayed.hasMarker) {
      return pluginReplayed.state;
    }
    let entries;
    try {
      const res = await readHost.session.entries(sessionId);
      if (Array.isArray(res?.entries)) entries = res.entries;
    } catch (error) {
      warn("failed to read session entries:", error instanceof Error ? error.message : error);
      if (options2.includeSession) throw error;
    }
    const events = buildSessionEvents(entries ?? [], pluginEntries, createdAtMs);
    const replayed = replayEvents(sessionId, createdAtMs, events);
    const state = replayed.state;
    if (replayed.hasLegacy && !replayed.hasMarker && !replayed.hasPluginTimeline) {
      const snapshot = {
        version: 1,
        view: state.view,
        meta: {
          createdAtMs: state.createdAtMs,
          hasTurn: state.hasTurn,
          toolCount: state.toolCount,
          covered: state.covered,
          lastReportEnd: state.lastReportEnd,
          activity: state.activity
        }
      };
      try {
        const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
        if (bytes <= MAX_PLUGIN_DATA_BYTES) {
          await readHost.session.pluginAppend(sessionId, [
            { key: KEY_SNAPSHOT, data: snapshot },
            { key: KEY_MIGRATION_MARKER, data: { version: 1 } }
          ]);
        }
      } catch (error) {
        warn(
          "failed to migrate legacy timeline state:",
          error instanceof Error ? error.message : error
        );
      }
    } else if (entries !== void 0 && !replayed.hasLegacy && !replayed.hasMarker && replayed.hasPluginTimeline) {
      try {
        await readHost.session.pluginAppend(sessionId, [
          { key: KEY_MIGRATION_MARKER, data: { version: 1 } }
        ]);
      } catch (error) {
        warn(
          "failed to record Timeline state marker:",
          error instanceof Error ? error.message : error
        );
      }
    }
    return state;
  }
  async function ensureState(sessionId, options2 = {}) {
    const force = options2.force === true;
    if (!force) {
      const cached = states.get(sessionId);
      if (cached) return cached;
    }
    const state = await loadStateFromHost(sessionId, options2);
    states.set(sessionId, state);
    return state;
  }
  async function appendEvents(sessionId, events) {
    if (!events || events.length === 0) return;
    const state = states.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    await host.session.pluginAppend(
      sessionId,
      events.map((ev) => ({ key: ev.type, data: ev.data }))
    );
    const now = Date.now();
    for (const ev of events) {
      applyTimelineEvent(state, ev.type, ev.data, now);
    }
  }
  async function getSettings2() {
    if (settingsCache) return settingsCache;
    try {
      const res = await host.settings.get();
      const raw = isPlainObject4(res) && hasOwn2(res, "settings") ? res.settings : isPlainObject4(res) ? res : {};
      settingsCache = normalizeStoredSettings(raw);
    } catch (error) {
      warn("failed to read plugin settings:", error instanceof Error ? error.message : error);
      settingsCache = defaultSettings();
    }
    return settingsCache;
  }
  async function saveSettings2(patch) {
    return withLock("__settings__", async () => {
      const current = await getSettings2();
      const next = mergeSettingsPatch(current, patch);
      const res = await host.settings.set(next);
      settingsCache = normalizeStoredSettings(
        isPlainObject4(res) && isPlainObject4(res.settings) ? res.settings : next
      );
      await publishSettings(settingsCache);
      return settingsCache;
    });
  }
  async function publishView(sessionId, view, extra = {}) {
    const settings = await getSettings2();
    const payload = { sessionId, view, settings };
    if (extra.focus != null) payload.focus = extra.focus;
    for (const panelId of ["timeline", "dock"]) {
      try {
        await host.ui.publish(panelId, sessionId, payload);
      } catch (error) {
        warn(
          `failed to publish timeline state to panel ${panelId}:`,
          error instanceof Error ? error.message : error
        );
      }
    }
  }
  async function publishState(sessionId, extra = {}) {
    const state = states.get(sessionId);
    if (!state) return;
    await publishView(sessionId, state.view, extra);
  }
  async function getUiView(sessionId) {
    const info = await host.session.info(sessionId);
    const createdAtMs = typeof info?.createdAtMs === "number" && Number.isFinite(info.createdAtMs) ? info.createdAtMs : (() => {
      const parsed = typeof info?.createdAt === "string" ? Date.parse(info.createdAt) : NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    })();
    let res;
    try {
      res = await host.session.pluginLog(sessionId);
    } catch (error) {
      warn("failed to read plugin log:", error instanceof Error ? error.message : error);
      return null;
    }
    const pluginEntries = Array.isArray(res?.entries) ? res.entries : [];
    const replayed = replayPluginEntries(sessionId, pluginEntries, createdAtMs);
    return replayed.hasPluginTimeline && replayed.hasMarker ? replayed.state.view : null;
  }
  async function getSessionMessages(sessionId) {
    return reportHost.session.messages(sessionId);
  }
  async function publishSettings(settings) {
    try {
      await host.ui.publish("settings", "", { settings });
    } catch (error) {
      warn(
        "failed to publish settings panel state:",
        error instanceof Error ? error.message : error
      );
    }
  }
  function getStaleSteps(sessionId) {
    return staleSteps.get(sessionId) ?? 0;
  }
  function incrementStaleSteps(sessionId) {
    const next = Math.min(getStaleSteps(sessionId) + 1, Number.MAX_SAFE_INTEGER);
    staleSteps.set(sessionId, next);
    return next;
  }
  function resetStaleSteps(sessionId) {
    staleSteps.set(sessionId, 0);
  }
  function retryMapFor(sessionId) {
    let map = reportRetry.get(sessionId);
    if (!map) {
      map = /* @__PURE__ */ new Map();
      reportRetry.set(sessionId, map);
    }
    return map;
  }
  function nextFocusNonce() {
    const now = Date.now();
    const next = now > lastFocusNonce ? now : lastFocusNonce + 1;
    lastFocusNonce = next;
    return next;
  }
  const runtime2 = {
    host,
    log,
    warn,
    error: errorLog,
    withLock,
    withSessionLock,
    ensureState,
    appendEvents,
    getSettings: getSettings2,
    saveSettings: saveSettings2,
    publishState,
    publishView,
    getUiView,
    getSessionMessages,
    publishSettings,
    getStaleSteps,
    incrementStaleSteps,
    resetStaleSteps,
    retryMapFor,
    nextFocusNonce,
    getCachedState(sessionId) {
      return states.get(sessionId);
    },
    snapshotState(sessionId) {
      const state = states.get(sessionId);
      return state ? { state, view: cloneView(state.view) } : null;
    },
    reportCheckRunner: null,
    reportScheduled: false,
    reportRunning: false,
    triggerReportCheck() {
      if (typeof runtime2.reportCheckRunner !== "function") return;
      if (runtime2.reportScheduled) return;
      runtime2.reportScheduled = true;
      setImmediate(() => {
        runtime2.reportScheduled = false;
        if (runtime2.reportRunning) return;
        if (typeof runtime2.reportCheckRunner !== "function") return;
        Promise.resolve().then(() => runtime2.reportCheckRunner()).catch((error) => {
          warn(
            "report check failed:",
            error instanceof Error ? error.message : error
          );
        });
      });
    }
  };
  return runtime2;
}

// plugins/timeline/src/tools.mjs
var hasOwn3 = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function toolOk(payload, details) {
  const output = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false
  };
  if (details !== void 0) output.details = details;
  return output;
}
function toolError(message) {
  return {
    content: [{ type: "text", text: String(message ?? "Timeline tool failed.") }],
    isError: true
  };
}
function parseOptionalTree(args) {
  if (!hasOwn3(args, "tree") || args.tree === null) return null;
  if (typeof args.tree !== "string") throw new Error("tree must be a string.");
  return validateId(args.tree, "tree");
}
function executeTree(runtime2, state, sessionId, toolCallId, args) {
  const view = state.view;
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (action === "start") {
    if (typeof args.id === "string" && args.id.trim().length > 0) {
      return toolError("The host assigns new tree IDs.");
    }
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (title.length === 0 || Array.from(title).length > 120) {
      return toolError("title must be 1\u2013120 characters.");
    }
    let description;
    if (!hasOwn3(args, "description") || args.description === null) {
      description = "";
    } else if (typeof args.description === "string" && Array.from(args.description.trim()).length <= 320) {
      description = args.description.trim();
    } else {
      return toolError("description must be at most 320 characters.");
    }
    const id = newId("tree", toolCallId);
    if (!view.trees.some((t) => t.id === id)) {
      if (view.trees.length >= DEFAULT_MAX_TREES) {
        return toolError(`At most ${DEFAULT_MAX_TREES} task trees.`);
      }
      const tree = {
        id,
        title,
        description,
        tasks: [],
        createdAt: Date.now()
      };
      return runtime2.appendEvents(sessionId, [
        { type: "timeline_tree_update", data: { callId: toolCallId, tree } }
      ]).then(async () => {
        await runtime2.publishState(sessionId);
        runtime2.triggerReportCheck();
        return treeResult(state);
      });
    }
    return runtime2.publishState(sessionId).then(() => treeResult(state));
  }
  if (action === "select") {
    if (hasOwn3(args, "title") && args.title !== null || hasOwn3(args, "description") && args.description !== null) {
      return toolError("Select accepts only an ID.");
    }
    const rawId = typeof args.id === "string" ? args.id : "";
    let id;
    try {
      id = validateId(rawId, "id");
    } catch (error) {
      return toolError(error.message);
    }
    if (!view.trees.some((t) => t.id === id)) {
      return toolError("Unknown task tree.");
    }
    return runtime2.appendEvents(sessionId, [
      { type: "timeline_select", data: { callId: toolCallId, treeId: id } }
    ]).then(async () => {
      await runtime2.publishState(sessionId);
      runtime2.triggerReportCheck();
      return treeResult(state);
    });
  }
  return toolError('action must be "start" or "select".');
}
function treeResult(state) {
  const view = state.view;
  return toolOk({
    activeTree: view.activeTreeId ?? null,
    trees: view.trees.map((t) => ({ id: t.id, title: t.title }))
  });
}
async function executeTaskPatch(runtime2, state, sessionId, toolCallId, tool, args) {
  const view = state.view;
  const isCreate = tool === "timeline_task_create";
  let requested = null;
  try {
    requested = parseOptionalTree(args);
  } catch (error) {
    return toolError(error.message);
  }
  const targetTreeId = requested ?? view.activeTreeId;
  const tree = targetTreeId ? view.trees.find((t) => t.id === targetTreeId) : void 0;
  if (!tree) {
    return toolError(
      requested == null ? "Start a tree with timeline_tree first." : "Unknown task tree."
    );
  }
  if (!hasOwn3(args, "tasks") || args.tasks === void 0) {
    return toolError("tasks array is required.");
  }
  let patches;
  try {
    patches = parseTaskPatches(args.tasks);
  } catch (error) {
    return toolError(`Invalid tasks argument: ${error.message}`);
  }
  const existing = new Set(tree.tasks.map((t) => t.id));
  const bad = patches.find((p) => existing.has(p.id) === isCreate);
  if (bad) {
    if (isCreate) {
      return toolError(
        `Task id '${bad.id}' already exists; update it with timeline_task_update instead.`
      );
    }
    let existingHint;
    if (tree.tasks.length === 0) {
      existingHint = "This tree currently has no tasks.";
    } else {
      const listed = tree.tasks.slice(0, 12).map((t) => t.id);
      existingHint = tree.tasks.length > 12 ? `Existing ids: ${listed.join(", ")} (+${tree.tasks.length - 12} more).` : `Existing ids: ${listed.join(", ")}.`;
    }
    return toolError(
      `Task id '${bad.id}' does not exist in this tree; create it with timeline_task_create (with a \`title\`), or check the existing ids. ${existingHint}`
    );
  }
  if (isCreate) {
    const missing = patches.find(
      (p) => !hasOwn3(p, "title") || p.title.trim().length === 0
    );
    if (missing) {
      return toolError(
        `New task '${missing.id}' is missing required \`title\` (1\u2013120 chars).`
      );
    }
  }
  const at = Date.now();
  let patched;
  try {
    patched = patchTasks(tree.tasks, patches, at, DEFAULT_MAX_TASKS, false);
  } catch (error) {
    return toolError(error.message);
  }
  const receipt = buildTaskReceipt(tree, patched, patches, at);
  const nextTree = cloneTree(tree);
  nextTree.tasks = patched.map((task) => {
    const copy = cloneTask(task);
    copy.history = [];
    return copy;
  });
  if (receipt) nextTree.lastTaskUpdate = at;
  else if (tree.lastTaskUpdate != null) nextTree.lastTaskUpdate = tree.lastTaskUpdate;
  const data = { callId: toolCallId, tree: nextTree };
  if (receipt) data.receipt = receipt;
  await runtime2.appendEvents(sessionId, [
    { type: "timeline_tree_update", data }
  ]);
  runtime2.resetStaleSteps(sessionId);
  await runtime2.publishState(sessionId);
  runtime2.triggerReportCheck();
  const updatedView = state.view;
  const editedId = nextTree.id;
  const currentTree = updatedView.trees.find((t) => t.id === editedId);
  let progress = null;
  let groups = [];
  let openLeaves = [];
  if (currentTree) {
    const m = measureAll(currentTree.tasks).get(null);
    if (m) progress = { progress: m.progress, status: m.status };
    const activeParents = new Set(
      currentTree.tasks.filter((task) => task.status !== "retired").map((task) => task.parent).filter((p) => p != null)
    );
    groups = currentTree.tasks.filter(
      (task) => task.status !== "retired" && activeParents.has(task.id)
    ).map((task) => task.id);
    openLeaves = currentTree.tasks.filter(
      (task) => task.status !== "retired" && task.status !== "done" && !activeParents.has(task.id)
    ).slice(0, 12).map((task) => ({ id: task.id, status: task.status }));
  }
  const priorities = prioritizedTasks(updatedView.trees, 12);
  return toolOk(
    {
      tree: editedId,
      progress,
      groups,
      openLeaves,
      priorities
    },
    { timeline: receipt ?? null }
  );
}
function executePull(state, args) {
  const view = state.view;
  let requested = null;
  try {
    requested = parseOptionalTree(args);
  } catch (error) {
    return toolError(error.message);
  }
  const targetId = requested ?? view.activeTreeId;
  const tree = targetId ? view.trees.find((t) => t.id === targetId) : void 0;
  if (requested != null && !tree) return toolError("Unknown task tree.");
  const defaultLimit = Math.min(DEFAULT_MAX_TASKS, 12);
  let limit = defaultLimit;
  if (hasOwn3(args, "limit") && args.limit !== null) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > DEFAULT_MAX_TASKS) {
      return toolError(`limit must be 1\u2013${DEFAULT_MAX_TASKS}.`);
    }
    limit = args.limit;
  }
  const readable = tree ? readableTreeJson(tree) : null;
  const counts = { active: 0, pending: 0, blocked: 0, paused: 0, done: 0 };
  const workRows = [];
  const blockedRows = [];
  let leafCount = 0;
  if (tree) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks.filter((t) => t.status !== "retired").map((t) => t.parent).filter((p) => p != null)
    );
    for (const task of tree.tasks) {
      if (parents.has(task.id) || task.status === "retired") continue;
      leafCount++;
      if (hasOwn3(counts, task.status)) counts[task.status]++;
      const effPrio = prios.get(task.id) ?? null;
      const prioKey = effPrio ?? "P4";
      const row = {
        id: task.id,
        parent: task.parent ?? null,
        title: task.title,
        status: task.status,
        done: [task.done[0], task.done[1]],
        note: task.note,
        priority: effPrio
      };
      if (task.status === "active") workRows.push([prioKey, 0, row]);
      else if (task.status === "pending") workRows.push([prioKey, 1, row]);
      else if (task.status === "blocked") blockedRows.push([prioKey, 2, row]);
    }
  }
  let next;
  if (workRows.length > 0) next = "work";
  else if (blockedRows.length > 0) next = "recheck-blocked";
  else if (counts.paused > 0) next = "paused";
  else if (leafCount > 0) next = "done";
  else next = "plan";
  const candidates = (workRows.length > 0 ? workRows : blockedRows).slice().sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    return a[1] - b[1];
  });
  const total = candidates.length;
  const hasMore = total > limit;
  const tasks = candidates.slice(0, limit).map((row) => row[2]);
  const payload = {
    tree: readable ? { id: readable.id, title: readable.title, progress: readable.progress } : null,
    next,
    counts,
    tasks,
    total,
    hasMore
  };
  if (view.error != null) payload.error = view.error;
  return toolOk(payload);
}
function executeRead(state, args) {
  const view = state.view;
  const strTrim = (value) => typeof value === "string" ? value.trim() : void 0;
  const treeArg = strTrim(args.tree);
  const taskArg = strTrim(args.task);
  const reportArg = strTrim(args.report);
  const annotationArg = strTrim(args.annotation);
  const statusArg = strTrim(args.status);
  const limitVal = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : void 0;
  if (annotationArg !== void 0 || reportArg !== void 0) {
    if (treeArg !== void 0 || taskArg !== void 0 || statusArg !== void 0 || limitVal !== void 0 || annotationArg !== void 0 && reportArg !== void 0) {
      return toolError("Read one report or annotation without other filters.");
    }
    if (annotationArg !== void 0) {
      const ann = view.annotations.find((a) => a.id === annotationArg);
      if (!ann) return toolError("Unknown user annotation.");
      let ctxVal = null;
      if (ann.target.kind === "report") {
        const report = view.reports.find((r) => r.id === ann.target.report);
        ctxVal = report ? cloneReport(report) : null;
      } else if (ann.target.kind === "tree") {
        const tree2 = view.trees.find((t) => t.id === ann.target.tree);
        ctxVal = tree2 ? readableTreeJson(tree2) : null;
      } else {
        const tree2 = view.trees.find((t) => t.id === ann.target.tree);
        if (tree2) {
          const readable2 = readableTreeJson(tree2);
          ctxVal = readable2.tasks.find((item) => item.id === ann.target.task) ?? null;
        }
      }
      return toolOk({ annotation: ann, context: ctxVal });
    }
    if (reportArg !== void 0) {
      const report = view.reports.find((r) => r.id === reportArg);
      if (!report) return toolError("Unknown Timeline report.");
      const annotations2 = view.annotations.filter(
        (a) => a.target.kind === "report" && a.target.report === report.id
      );
      return toolOk({ report: cloneReport(report), annotations: annotations2 });
    }
  }
  const targetTreeId = treeArg !== void 0 ? treeArg : view.activeTreeId;
  const tree = targetTreeId != null ? view.trees.find((t) => t.id === targetTreeId) : void 0;
  if (treeArg !== void 0 && !tree) return toolError("Unknown task tree.");
  const readable = tree ? readableTreeJson(tree) : null;
  if (statusArg !== void 0 || limitVal !== void 0) {
    if (taskArg !== void 0) return toolError("Use either task or a status query.");
    const statusFilter = statusArg !== void 0 ? statusArg : "unfinished";
    let limit = 12;
    if (limitVal !== void 0) {
      if (limitVal < 1 || limitVal > 50) return toolError("limit must be 1\u201350.");
      limit = limitVal;
    }
    const matched = [];
    if (tree && readable) {
      for (const item of readable.tasks) {
        if (item.kind !== "leaf") continue;
        const st = typeof item.status === "string" ? item.status : "";
        const ok = statusFilter === "unfinished" ? st !== "done" && st !== "retired" : st === statusFilter;
        if (!ok) continue;
        const idStr = typeof item.id === "string" ? item.id : "";
        const openAnns = view.annotations.filter(
          (a) => a.reply == null && a.target.kind === "task" && a.target.tree === tree.id && a.target.task === idStr
        ).length;
        const eff = typeof item.effectivePriority === "string" ? item.effectivePriority : "P4";
        matched.push([
          eff,
          {
            id: item.id,
            parent: item.parent,
            title: item.title,
            status: item.status,
            done: item.done,
            note: item.note,
            priority: item.priority,
            effectivePriority: item.effectivePriority,
            openAnnotations: openAnns
          }
        ]);
      }
    }
    matched.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const total = matched.length;
    const tasks = matched.slice(0, limit).map((pair) => pair[1]);
    return toolOk({
      tree: readable ? { id: readable.id, title: readable.title, progress: readable.progress } : null,
      tasks,
      total,
      hasMore: total > limit
    });
  }
  let foundTask;
  if (taskArg !== void 0) {
    if (!readable) return toolError("Unknown task.");
    const found = readable.tasks.find((item) => item.id === taskArg);
    if (!found) return toolError("Unknown task.");
    foundTask = found;
  }
  const trees = view.trees.map((t) => ({ id: t.id, title: t.title }));
  const recent = view.reports.slice(-3).map(cloneReport);
  const annotations = view.annotations.filter((a) => {
    if (a.target.kind === "report") return false;
    if (a.target.kind === "tree") {
      return tree != null && tree.id === a.target.tree && taskArg === void 0;
    }
    return tree != null && tree.id === a.target.tree && (taskArg === void 0 || a.target.task === taskArg);
  });
  const out = {
    tree: foundTask !== void 0 ? readable ? { id: readable.id, title: readable.title, progress: readable.progress } : null : readable,
    trees,
    reports: { total: view.reports.length, recent },
    annotations,
    error: view.error ?? null
  };
  if (foundTask !== void 0) out.task = foundTask;
  return toolOk(out);
}
async function executeReply(runtime2, state, sessionId, args) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (id.length === 0) return toolError("id is required.");
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text.length === 0 || Array.from(text).length > 4e3) {
    return toolError("text must be 1\u20134000 characters.");
  }
  const view = state.view;
  const existing = view.annotations.find((a) => a.id === id);
  if (!existing) return toolError("Unknown user annotation.");
  if (existing.reply != null) {
    if (existing.reply.text !== text) {
      return toolError("A saved annotation reply cannot be replaced.");
    }
  } else {
    await runtime2.appendEvents(sessionId, [
      {
        type: "timeline_annotation_reply",
        data: { annotationId: id, text, createdAt: Date.now() }
      }
    ]);
  }
  await runtime2.publishState(sessionId);
  runtime2.triggerReportCheck();
  const ann = state.view.annotations.find((a) => a.id === id);
  if (ann && ann.control) {
    return toolOk({
      annotation: id,
      replied: true,
      planState: ann.control.outcome?.status ?? "unconfirmed"
    });
  }
  return toolOk({ annotation: id, resolved: true });
}
async function handleTimelineTool(runtime2, ctx) {
  const tool = typeof ctx.tool === "string" ? ctx.tool : "";
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
  const toolCallId = typeof ctx.toolCallId === "string" ? ctx.toolCallId : "";
  const args = isPlainObject2(ctx.arguments) ? ctx.arguments : {};
  if (!sessionId) return toolError("Session not loaded.");
  try {
    return await runtime2.withSessionLock(sessionId, async () => {
      const state = await runtime2.ensureState(sessionId);
      switch (tool) {
        case "timeline_tree":
          return executeTree(runtime2, state, sessionId, toolCallId, args);
        case "timeline_task_create":
        case "timeline_task_update":
          return executeTaskPatch(
            runtime2,
            state,
            sessionId,
            toolCallId,
            tool,
            args
          );
        case "timeline_pull":
          return executePull(state, args);
        case "timeline_read":
          return executeRead(state, args);
        case "timeline_reply":
          return executeReply(runtime2, state, sessionId, args);
        default:
          return toolError(`Unknown timeline tool: ${tool}`);
      }
    });
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}

// plugins/timeline/src/actions.mjs
import { randomUUID } from "node:crypto";
var hasOwn4 = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function resolveSessionId(ctx, params) {
  const fromParams = typeof params.sessionId === "string" && params.sessionId.length > 0 ? params.sessionId : null;
  const fromContext = typeof ctx.sessionId === "string" && ctx.sessionId.length > 0 ? ctx.sessionId : null;
  const sessionId = fromParams ?? fromContext;
  if (!sessionId) throw new PluginError("Session not loaded.");
  return sessionId;
}
async function sessionIsRunning(runtime2, sessionId) {
  try {
    const info = await runtime2.host.session.info(sessionId);
    return info?.isRunning === true;
  } catch {
    return false;
  }
}
async function tryEnqueueSteering(runtime2, sessionId, prompt) {
  try {
    const result = await runtime2.host.session.enqueue(sessionId, prompt, "steer");
    return result?.accepted === true;
  } catch (error) {
    runtime2.warn(
      "Could not queue Timeline input:",
      error instanceof Error ? error.message : error
    );
    return false;
  }
}
function formatAnnotationPrompt(view, ann) {
  let context;
  if (ann.target.kind === "report") {
    const report = view.reports.find((r) => r.id === ann.target.report);
    context = report ? {
      kind: "report",
      report: report.id,
      level: report.level,
      start: report.start,
      end: report.end,
      summary: report.summary
    } : { kind: "report", report: ann.target.report };
  } else if (ann.target.kind === "tree") {
    const tree = view.trees.find((t) => t.id === ann.target.tree);
    context = tree ? {
      kind: "tree",
      tree: tree.id,
      treeTitle: tree.title,
      description: tree.description
    } : { kind: "tree", tree: ann.target.tree };
  } else {
    const tree = view.trees.find((t) => t.id === ann.target.tree);
    const task = tree ? tree.tasks.find((item) => item.id === ann.target.task) : void 0;
    if (tree && task) {
      const measures = measureAll(tree.tasks);
      const prog = measures.get(task.id);
      context = {
        kind: "task",
        tree: tree.id,
        treeTitle: tree.title,
        task: task.id,
        taskTitle: task.title,
        status: prog ? prog.status : task.status,
        progress: prog ? prog.progress : null,
        description: task.description,
        note: task.note,
        priority: task.priority ?? null
      };
    } else {
      context = {
        kind: "task",
        tree: ann.target.tree,
        task: ann.target.task
      };
    }
  }
  const contextJson = JSON.stringify(context);
  if (ann.control) {
    return `Timeline work control request (${ann.control.action}):
Reply reference: ${ann.id}
Context: ${contextJson}
User request: ${ann.text}

Record new tasks with timeline_task_create and task state changes with timeline_task_update, then use timeline_reply with id="${ann.id}" to report the outcome or blocker.`;
  }
  return `Timeline discussion:
Reply reference: ${ann.id}
Context: ${contextJson}
User message: ${ann.text}

At a safe checkpoint, address the user's message. Save the outcome with timeline_reply using id="${ann.id}", then continue ongoing work.`;
}
function controlText(action) {
  return action === "pause" ? "At a safe checkpoint, pause active and pending tasks in this scope and record why. Keep saved progress and existing blockers. Continue other requested work if any, or finish the turn." : "Continue the selected work, preserving progress. Check blocked dependencies and activate an eligible leaf before working.";
}
async function getState(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const cached = runtime2.snapshotState(sessionId);
  if (cached) {
    const settings = await runtime2.getSettings();
    await runtime2.publishState(sessionId);
    return { sessionId, view: cached.view, settings };
  }
  const uiView = await runtime2.getUiView(sessionId);
  if (uiView) {
    const settings = await runtime2.getSettings();
    await runtime2.publishView(sessionId, uiView);
    return { sessionId, view: uiView, settings };
  }
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    const settings = await runtime2.getSettings();
    await runtime2.publishState(sessionId);
    return { sessionId, view: state.view, settings };
  });
}
async function annotate(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const trimmed = typeof params.text === "string" ? params.text.trim() : "";
  if (trimmed.length === 0 || Array.from(trimmed).length > 4e3) {
    throw new PluginError("Annotation text must be 1\u20134000 characters.");
  }
  if (typeof params.id !== "string") {
    throw new PluginError("Annotation id must be a string.");
  }
  const id = params.id;
  const target = normalizeTarget(params.target);
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    const view = state.view;
    const prev = view.annotations.find((a) => a.id === id);
    if (prev) {
      if (prev.control != null || prev.text !== trimmed || !targetsEqual(prev.target, target)) {
        throw new PluginError(
          "An annotation identity cannot be reused for different content."
        );
      }
      await runtime2.publishState(sessionId);
      return {
        view: state.view,
        annotationId: id,
        treeId: null,
        reused: true,
        notified: false,
        promptToSend: null
      };
    }
    if (view.annotations.length >= MAX_ANNOTATIONS) {
      throw new PluginError("Maximum annotations reached for this session.");
    }
    let targetOk;
    if (target.kind === "report") {
      targetOk = view.reports.some((r) => r.id === target.report);
    } else if (target.kind === "tree") {
      targetOk = view.trees.some((t) => t.id === target.tree);
    } else {
      targetOk = view.trees.some(
        (t) => t.id === target.tree && t.tasks.some(
          (task) => task.id === target.task && task.status !== "retired"
        )
      );
    }
    if (!targetOk) throw new PluginError("Unknown available Timeline target.");
    const ann = {
      id,
      target,
      text: trimmed,
      createdAt: Date.now(),
      reply: null
    };
    await runtime2.appendEvents(sessionId, [
      { type: "timeline_annotation_add", data: { annotation: ann } }
    ]);
    const nextView = state.view;
    const prompt = formatAnnotationPrompt(nextView, ann);
    const running = await sessionIsRunning(runtime2, sessionId);
    const notified = running ? await tryEnqueueSteering(runtime2, sessionId, prompt) : false;
    await runtime2.publishState(sessionId);
    runtime2.triggerReportCheck();
    return {
      view: state.view,
      annotationId: id,
      treeId: null,
      reused: false,
      notified,
      promptToSend: notified ? null : prompt
    };
  });
}
async function controlTask(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const action = params.action;
  if (action !== "pause" && action !== "resume") {
    throw new PluginError('action must be "pause" or "resume".');
  }
  if (typeof params.treeId !== "string") {
    throw new PluginError("treeId must be a string.");
  }
  if (params.taskId !== void 0 && params.taskId !== null && typeof params.taskId !== "string") {
    throw new PluginError("taskId must be a string.");
  }
  const target = params.taskId != null ? { kind: "task", tree: params.treeId, task: params.taskId } : { kind: "tree", tree: params.treeId };
  const text = controlText(action);
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    const now = Date.now();
    const curView = state.view;
    if (pendingControlExists(curView.annotations, target, curView.trees, now)) {
      throw new PluginError(
        "A control request for this scope is already awaiting confirmation."
      );
    }
    if (curView.annotations.length >= MAX_ANNOTATIONS) {
      throw new PluginError("Maximum annotations reached for this session.");
    }
    const ann = {
      id: newId("note", null),
      target,
      text,
      createdAt: now,
      reply: null,
      control: {
        action,
        delivery: "sending",
        outcome: null
      }
    };
    await runtime2.appendEvents(sessionId, [
      { type: "timeline_annotation_add", data: { annotation: ann } }
    ]);
    const prompt = formatAnnotationPrompt(state.view, ann);
    let notified = false;
    const running = await sessionIsRunning(runtime2, sessionId);
    if (running) {
      notified = await tryEnqueueSteering(runtime2, sessionId, prompt);
      await runtime2.appendEvents(sessionId, [
        {
          type: "timeline_annotation_delivery",
          data: {
            annotationId: ann.id,
            delivery: notified ? "accepted" : "unknown"
          }
        }
      ]);
    }
    await runtime2.publishState(sessionId);
    runtime2.triggerReportCheck();
    return {
      view: state.view,
      annotationId: ann.id,
      treeId: params.treeId,
      reused: false,
      notified,
      promptToSend: notified ? null : prompt
    };
  });
}
async function markDelivery(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const delivery = params.delivery;
  if (!["sending", "accepted", "unknown"].includes(delivery)) {
    throw new PluginError('delivery must be "accepted" or "unknown".');
  }
  if (typeof params.id !== "string") {
    throw new PluginError("id must be a string.");
  }
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    await runtime2.appendEvents(sessionId, [
      {
        type: "timeline_annotation_delivery",
        data: { annotationId: params.id, delivery }
      }
    ]);
    await runtime2.publishState(sessionId);
    return { view: state.view };
  });
}
async function setPriority(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (typeof params.treeId !== "string" || typeof params.taskId !== "string") {
    throw new PluginError("treeId and taskId must be strings.");
  }
  let priority = null;
  if (params.priority !== void 0 && params.priority !== null) {
    if (!["P0", "P1", "P2", "P3"].includes(params.priority)) {
      throw new PluginError("priority must be P0, P1, P2, P3, or null.");
    }
    priority = params.priority;
  }
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    const prevView = state.view;
    const prevTree = prevView.trees.find((t) => t.id === params.treeId);
    if (!prevTree) throw new PluginError("Unknown Timeline tree.");
    const prevTask = prevTree.tasks.find(
      (t) => t.id === params.taskId && t.status !== "retired"
    );
    if (!prevTask) throw new PluginError("Unknown available Timeline task.");
    if ((prevTask.priority ?? null) === priority) {
      return { view: state.view };
    }
    const wasP0Explicit = prevTask.priority === "P0";
    const wasP0Eff = prioritiesOf(prevTree.tasks).get(params.taskId) === "P0";
    await runtime2.appendEvents(sessionId, [
      {
        type: "timeline_priority",
        data: {
          treeId: params.treeId,
          taskId: params.taskId,
          priority,
          createdAt: Date.now()
        }
      }
    ]);
    const nextView = state.view;
    const nextTree = nextView.trees.find((t) => t.id === params.treeId);
    const nowP0Eff = nextTree ? prioritiesOf(nextTree.tasks).get(params.taskId) === "P0" : false;
    const changed = priority === "P0" || wasP0Explicit || wasP0Eff !== nowP0Eff;
    if (changed && await sessionIsRunning(runtime2, sessionId)) {
      const prios = prioritizedTasks(nextView.trees, 12);
      const msg = `Timeline priority update: P0 changed. At the next safe checkpoint, prefer the highest-priority eligible work within the current goal.
Eligible prioritized tasks: ${JSON.stringify(prios)}`;
      await tryEnqueueSteering(runtime2, sessionId, msg);
    }
    await runtime2.publishState(sessionId);
    runtime2.triggerReportCheck();
    return { view: state.view };
  });
}
async function importCheckpoint(runtime2, state, sessionId, callId, content, copy, shouldContinue) {
  const view = state.view;
  const deterministicId = newId("tree", content);
  const existing = !copy ? view.trees.find((t) => t.id === deterministicId) : void 0;
  if (existing) {
    const tid = existing.id;
    await runtime2.appendEvents(sessionId, [
      { type: "timeline_select", data: { callId, treeId: tid } }
    ]);
    const prompt2 = shouldContinue ? `Continue working on the selected Timeline task tree \`${existing.title}\` (id: \`${tid}\`). Call timeline_pull to check active or pending tasks and proceed.` : null;
    await runtime2.publishState(sessionId);
    runtime2.triggerReportCheck();
    return {
      view: state.view,
      annotationId: null,
      treeId: tid,
      reused: true,
      notified: false,
      promptToSend: prompt2
    };
  }
  if (view.trees.length >= 30) {
    throw new PluginError("At most 30 task trees.");
  }
  const treeId = view.trees.some((t) => t.id === deterministicId) ? newId("tree", null) : deterministicId;
  const now = Date.now();
  const { tree, annotations } = restoreCheckpointFromString(content, treeId, now);
  if (view.annotations.length + annotations.length > MAX_ANNOTATIONS) {
    throw new PluginError(
      "Importing discussions would exceed the session annotation limit."
    );
  }
  const title = tree.title;
  await runtime2.appendEvents(sessionId, [
    { type: "timeline_import", data: { callId, tree, annotations } }
  ]);
  const prompt = shouldContinue ? `An exported Timeline task tree \`${title}\` (id: \`${treeId}\`) was imported. Active tasks were paused on import; review the plan with timeline_read / timeline_pull and continue the work.` : null;
  await runtime2.publishState(sessionId);
  runtime2.triggerReportCheck();
  return {
    view: state.view,
    annotationId: null,
    treeId,
    reused: false,
    notified: false,
    promptToSend: prompt
  };
}
async function importTree(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime2, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before importing a task tree."
    );
  }
  if (typeof params.content !== "string") {
    throw new PluginError("Timeline checkpoint content must be a string.");
  }
  const callId = typeof params.callId === "string" && params.callId.length > 0 ? params.callId : randomUUID();
  const copy = params.copy === true;
  const shouldContinue = params.shouldContinue === true;
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    return importCheckpoint(
      runtime2,
      state,
      sessionId,
      callId,
      params.content,
      copy,
      shouldContinue
    );
  });
}
async function importFromPath(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime2, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before importing a task tree."
    );
  }
  if (typeof params.path !== "string" || params.path.trim().length === 0) {
    throw new PluginError("path must be a non-empty string.");
  }
  let res;
  try {
    res = await runtime2.host.workspace.readText(
      sessionId,
      params.path,
      CHECKPOINT_BYTES
    );
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const content = res?.text;
  if (typeof content !== "string") {
    throw new PluginError("Failed to read Timeline checkpoint file.");
  }
  if (Buffer.byteLength(content, "utf8") > CHECKPOINT_BYTES) {
    throw new PluginError("Timeline checkpoint exceeds 2 MiB.");
  }
  const callId = randomUUID();
  const copy = params.copy === true;
  const shouldContinue = params.shouldContinue === true;
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    return importCheckpoint(
      runtime2,
      state,
      sessionId,
      callId,
      content,
      copy,
      shouldContinue
    );
  });
}
async function removeTree(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime2, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before deleting a task tree."
    );
  }
  if (typeof params.treeId !== "string") {
    throw new PluginError("treeId must be a string.");
  }
  const treeId = params.treeId;
  return runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId);
    const tree = state.view.trees.find((t) => t.id === treeId);
    if (!tree) throw new PluginError("Unknown Timeline tree.");
    const title = tree.title;
    await runtime2.appendEvents(sessionId, [
      { type: "timeline_remove", data: { treeId } }
    ]);
    await runtime2.publishState(sessionId);
    runtime2.triggerReportCheck();
    return {
      view: state.view,
      annotationId: null,
      treeId,
      reused: false,
      notified: false,
      promptToSend: `Timeline task tree \`${title}\` (id: \`${treeId}\`) was removed by the user.`
    };
  });
}
async function focusTree(runtime2, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const treeId = typeof params.treeId === "string" ? params.treeId : null;
  return runtime2.withSessionLock(sessionId, async () => {
    await runtime2.ensureState(sessionId);
    const nonce = runtime2.nextFocusNonce();
    await runtime2.publishState(sessionId, {
      focus: { treeId, tab: "tasks", nonce }
    });
    return { ok: true };
  });
}
async function getSettings(runtime2) {
  const settings = await runtime2.getSettings();
  return { settings };
}
async function saveSettings(runtime2, params) {
  const patch = hasOwn4(params, "settings") ? params.settings : params;
  if (!isPlainObject2(patch)) throw new PluginError("settings must be an object.");
  const settings = await runtime2.saveSettings(patch);
  return { settings };
}
async function handleUiCall(runtime2, ctx) {
  const method = typeof ctx.method === "string" ? ctx.method : "";
  const params = isPlainObject2(ctx.params) ? ctx.params : {};
  switch (method) {
    case "getState":
      return getState(runtime2, ctx, params);
    case "annotate":
      return annotate(runtime2, ctx, params);
    case "controlTask":
      return controlTask(runtime2, ctx, params);
    case "markDelivery":
      return markDelivery(runtime2, ctx, params);
    case "setPriority":
      return setPriority(runtime2, ctx, params);
    case "importTree":
      return importTree(runtime2, ctx, params);
    case "importFromPath":
      return importFromPath(runtime2, ctx, params);
    case "removeTree":
      return removeTree(runtime2, ctx, params);
    case "focusTree":
      return focusTree(runtime2, ctx, params);
    case "getSettings":
      return getSettings(runtime2);
    case "saveSettings":
      return saveSettings(runtime2, params);
    default:
      throw new Error(`Unknown Timeline UI method: ${method}`);
  }
}

// plugins/timeline/src/reminder.mjs
var CONTEXT_ITEM_LIMIT = 12;
var CONTEXT_NOTE_LIMIT = 160;
function priorityKey(prios, id) {
  const p = prios.get(id);
  return p != null ? p : "P4";
}
function buildTimelineTurnReminder(view, staleSteps, reminderIterations, includePlanSnapshot) {
  const sections = [];
  const treeSummaries = [];
  for (const tree of view.trees) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks.filter((t) => t.status !== "retired").map((t) => t.parent).filter((p) => p != null)
    );
    const unfinished = tree.tasks.filter(
      (t) => !parents.has(t.id) && t.status !== "done" && t.status !== "retired"
    ).slice().sort((a, b) => {
      const pa = priorityKey(prios, a.id);
      const pb = priorityKey(prios, b.id);
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });
    const unfinishedCount = unfinished.length;
    const tasksSlice = unfinished.slice(0, CONTEXT_ITEM_LIMIT);
    const byId = new Map(tree.tasks.map((t) => [t.id, t]));
    const groups = /* @__PURE__ */ new Set();
    for (const task of tasksSlice) {
      let parent = task.parent ?? null;
      while (parent != null) {
        if (groups.size >= CONTEXT_ITEM_LIMIT || groups.has(parent)) break;
        groups.add(parent);
        parent = byId.get(parent)?.parent ?? null;
      }
    }
    const status = measureAll(tree.tasks).get(null)?.status ?? "pending";
    const obj = {
      id: tree.id,
      title: tree.title,
      status
    };
    if (unfinishedCount > 0) obj.unfinished = unfinishedCount;
    if (view.activeTreeId === tree.id) {
      if (groups.size > 0) {
        const grpList = tree.tasks.filter((t) => groups.has(t.id)).map((t) => {
          const g = { id: t.id, title: t.title };
          if (t.parent != null) g.parent = t.parent;
          return g;
        });
        obj.groups = grpList;
      }
      const taskList = tasksSlice.map((t) => {
        const item = {
          id: t.id,
          title: t.title,
          status: t.status
        };
        if (t.parent != null) item.parent = t.parent;
        if (!(t.done[0] === 0 && t.done[1] === 1)) item.done = [t.done[0], t.done[1]];
        if (t.note && t.note.length > 0) {
          item.note = Array.from(t.note).slice(0, CONTEXT_NOTE_LIMIT).join("");
        }
        const prio = prios.get(t.id);
        if (prio != null) item.priority = prio;
        return item;
      });
      obj.tasks = taskList;
    }
    treeSummaries.push(obj);
  }
  const openAnns = view.annotations.filter(
    (a) => a.reply == null && (a.control == null || a.control.outcome == null)
  );
  if (treeSummaries.length > 0 && includePlanSnapshot || openAnns.length > 0) {
    const prios = prioritizedTasks(view.trees, CONTEXT_ITEM_LIMIT);
    const planObj = {
      selectedTree: view.activeTreeId ?? null,
      trees: treeSummaries
    };
    if (prios.length > 0) planObj.priorities = prios;
    if (openAnns.length > 0) {
      planObj.openAnnotations = openAnns.slice(0, CONTEXT_ITEM_LIMIT).map((a) => {
        const item = { id: a.id, target: a.target };
        if (a.control) item.requestedAction = a.control.action;
        return item;
      });
    }
    let text = `<timeline_state>${JSON.stringify(planObj)}</timeline_state>`;
    if (openAnns.length > 0) {
      text += "\nAddress open discussions at a safe checkpoint. Use timeline_read with annotation set to the ID if you need the full message or context. Save replies with timeline_reply. Apply pause or continue to the requested scope before confirming it.";
    }
    sections.push(text);
  }
  if (view.trees.length > 0 && staleSteps >= reminderIterations) {
    sections.push(
      "Checkpoint: update the current goal's task tree silently before or alongside your next step if progress has changed, and use timeline_pull before final completion."
    );
  }
  return sections.length > 0 ? sections.join("\n\n") : null;
}

// plugins/timeline/src/reports.mjs
var REPORT_CHECK_INTERVAL_MS = 6e4;
function noActivityText(language) {
  switch (language) {
    case "zh-CN":
      return "\u65E0\u6D3B\u52A8\u3002";
    case "ja":
      return "\u6D3B\u52D5\u306F\u3042\u308A\u307E\u305B\u3093\u3002";
    case "es":
      return "Sin actividad.";
    case "fr":
      return "Aucune activit\xE9.";
    case "de":
      return "Keine Aktivit\xE4t.";
    case "ru":
      return "\u041D\u0435\u0442 \u0430\u043A\u0442\u0438\u0432\u043D\u043E\u0441\u0442\u0438.";
    case "pt":
      return "Sem atividade.";
    default:
      return "No activity.";
  }
}
function languageLabel(language) {
  switch (language) {
    case "en":
      return "English";
    case "zh-CN":
      return "\u7B80\u4F53\u4E2D\u6587";
    case "ja":
      return "\u65E5\u672C\u8A9E";
    case "es":
      return "Espa\xF1ol";
    case "fr":
      return "Fran\xE7ais";
    case "de":
      return "Deutsch";
    case "ru":
      return "\u0420\u0443\u0441\u0441\u043A\u0438\u0439";
    case "pt":
      return "Portugu\xEAs (Brasil)";
    default:
      return null;
  }
}
function resolveReportLanguage(settings, appLocale) {
  const configured = settings?.language ?? "ui";
  if (configured === "chat") return null;
  if (configured === "ui") {
    const locale = appLocale ?? "zh-CN";
    if (locale.startsWith("zh")) return "zh-CN";
    if (["ja", "es", "fr", "de", "ru", "pt"].includes(locale)) return locale;
    return "en";
  }
  return languageLabel(configured) ? configured : null;
}
function isoMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return String(ms);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  return date.toISOString();
}
function nextRetryEntry(now, prev) {
  const previousFailures = prev ? prev.consecutiveFailures ?? 0 : 0;
  const failures = Math.min(previousFailures + 1, 4294967295);
  const shift = Math.min(Math.max(failures - 1, 0), 4);
  const delayMs = Math.min(MINUTE_MS * 2 ** shift, 15 * MINUTE_MS);
  return {
    retryAt: now + delayMs,
    consecutiveFailures: failures
  };
}
function baseStart(state, sessionCreatedMs, now) {
  if (state.toolCount === 0 && state.lastReportEnd === sessionCreatedMs) {
    return state.activity.open ?? now;
  }
  return state.lastReportEnd;
}
function baseDue(state, sessionCreatedMs, now, period) {
  const start = baseStart(state, sessionCreatedMs, now);
  let last = start;
  for (const report of state.view.reports) {
    if (report.level !== 0) continue;
    const value = Math.max(report.createdAt ?? report.end, report.end);
    if (value > last) last = value;
  }
  if (now - last < period) return false;
  return state.toolCount > state.covered || state.activity.olderWorkMs > 0 || activeRanges(state.activity, start, now).length > 0 || state.activity.open === now;
}
function baseEnd(state, snapshot, now) {
  if (state.toolCount === state.covered) return now;
  if (!snapshot) return null;
  if (snapshot.toolCount <= state.covered) return null;
  if (snapshot.toolCount === state.toolCount) return now;
  if (snapshot.time > state.lastReportEnd && snapshot.time <= now) {
    return snapshot.time;
  }
  return null;
}
function reportRanges(report, activity) {
  if (report.ranges != null) {
    return report.ranges.map((range) => [range[0], range[1]]);
  }
  if (report.start >= activity.start) {
    return activeRanges(activity, report.start, report.end);
  }
  return null;
}
function rollupBatch(reports, level, period, policy, now) {
  const parents = reports.filter((r) => r.level === level && r.policy === policy);
  const used = /* @__PURE__ */ new Set();
  for (const parent of parents) {
    for (const childId of parent.children ?? []) used.add(childId);
  }
  const available = reports.filter(
    (r) => r.level === Math.max(0, level - 1) && r.policy === policy && Math.max(r.createdAt ?? r.end, r.end) <= now && !used.has(r.id)
  ).map(cloneReport).sort((a, b) => a.end - b.end);
  const start = parents.length === 0 ? available[0]?.start ?? now : parents.reduce(
    (max, r) => Math.max(max, Math.max(r.createdAt ?? r.end, r.end)),
    -Infinity
  );
  if (!Number.isFinite(start)) return [];
  return now - start >= period ? available : [];
}
async function summarizeReport(runtime2, sessionId, draft, snapshot, children, previousSummary, settings, language) {
  const label = language ? languageLabel(language) : null;
  const style = label ? `${REPORT_STYLE}

All titles, descriptions, user-facing texts must be written in ${label}.` : REPORT_STYLE;
  const promptList = Array.isArray(settings.levelPrompts) ? settings.levelPrompts : [];
  const extraRaw = promptList[draft.level];
  const extra = typeof extraRaw === "string" && extraRaw.trim().length > 0 ? extraRaw.trim() : null;
  let question = `Write a Timeline report for ${isoMs(draft.start)} to ${isoMs(draft.end)}.
`;
  if (children.length === 0) {
    question += "Report changes supported by the available record for this period. Use earlier work as background.\nDo not call any tools. Output ONLY the raw JSON object.\n\n";
  } else {
    question += "Use the completed child reports as evidence for this period.\n\n";
  }
  question += `Reporting focus:
${effectiveSummaryPrompt(settings)}`;
  if (extra) question += `

Level guidance:
${extra}`;
  question += "\n\n";
  if (children.length === 0) {
    if (previousSummary) {
      question += `Previous summary (for comparison only):
${JSON.stringify(previousSummary)}`;
    }
  } else {
    const childItems = children.map((child) => ({
      start: isoMs(child.start),
      end: isoMs(child.end),
      summary: child.summary
    }));
    question += `Combine these completed child reports:
${JSON.stringify(childItems)}`;
  }
  const messages = [
    {
      role: "user",
      content: [{ type: "text", text: question }],
      timestamp: Date.now()
    }
  ];
  const maxTokens = effectiveReportMaxTokens(settings);
  const response = await runtime2.host.llm.complete(sessionId, {
    purpose: "report",
    systemPrompt: style,
    messages,
    maxTokens
  });
  const text = typeof response?.text === "string" ? response.text : "";
  return parseSummary(text, language);
}
async function checkSessionReports(runtime2, sessionId) {
  const settings = await runtime2.getSettings();
  if (!isEnabled(settings) || !isReportsEnabled(settings)) return;
  const intervalMs = effectiveIntervalMs(settings);
  const rollupFactors = effectiveRollupFactors(settings);
  const periods = reportPeriods(intervalMs, rollupFactors);
  const policy = JSON.stringify([intervalMs, ...rollupFactors]);
  const language = resolveReportLanguage(settings, null);
  const retryMap = runtime2.retryMapFor(sessionId);
  let snapshotLoaded = false;
  let cachedSnapshot = null;
  async function getSnapshot(state) {
    if (snapshotLoaded) return cachedSnapshot;
    snapshotLoaded = true;
    try {
      const res = await runtime2.getSessionMessages(sessionId);
      const messages = Array.isArray(res?.messages) ? res.messages : [];
      let count = 0;
      for (const message of messages) {
        if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part && part.type === "toolCall") count++;
        }
      }
      const toolCount = Math.max(count, state?.toolCount ?? 0);
      cachedSnapshot = {
        messages,
        toolCount,
        seq: toolCount,
        time: Date.now()
      };
    } catch (error) {
      runtime2.warn(
        "failed to read session messages for report:",
        error instanceof Error ? error.message : error
      );
      cachedSnapshot = null;
    }
    return cachedSnapshot;
  }
  let plan0 = null;
  await runtime2.withSessionLock(sessionId, async () => {
    const state = await runtime2.ensureState(sessionId, {
      force: true,
      includeSession: true
    });
    const now = Date.now();
    const createdAtMs = state.createdAtMs;
    const retry = retryMap.get(0);
    if (now < (retry?.retryAt ?? 0)) return;
    if (!baseDue(state, createdAtMs, now, periods[0])) return;
    const snapshot = await getSnapshot(state);
    const end = baseEnd(state, snapshot, now);
    if (end == null) return;
    const count = snapshot ? snapshot.toolCount : state.toolCount;
    const start = baseStart(state, createdAtMs, now);
    const ranges = activeRanges(state.activity, start, end);
    const older = start === state.lastReportEnd ? state.activity.olderWorkMs : 0;
    const workMs = ranges.reduce((sum, [from, to]) => sum + (to - from), older);
    const isModel = count > state.covered;
    const draft = {
      id: newId("report", null),
      level: 0,
      start,
      end,
      policy,
      children: [],
      source: isModel ? "model" : "no-activity",
      toolCount: Math.max(0, count - state.covered),
      covered: count,
      contextSeq: snapshot?.seq ?? 0,
      workMs,
      ranges,
      summary: {
        progress: [noActivityText(language)],
        uncertainties: [],
        userActions: []
      }
    };
    const previous = state.view.reports.slice().reverse().find((r) => r.level === 0 && r.end <= start);
    plan0 = {
      draft,
      isModel,
      snapshot,
      previousSummary: previous?.summary ?? null
    };
  });
  if (plan0) {
    let summary = plan0.draft.summary;
    let failure = null;
    if (plan0.isModel) {
      if (!plan0.snapshot) {
        failure = "Session messages are unavailable for the report.";
      } else {
        try {
          summary = await summarizeReport(
            runtime2,
            sessionId,
            plan0.draft,
            plan0.snapshot,
            [],
            plan0.previousSummary,
            settings,
            language
          );
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    }
    await runtime2.withSessionLock(sessionId, async () => {
      const state = await runtime2.ensureState(sessionId);
      if (failure == null) {
        const report = { ...plan0.draft, summary, createdAt: Date.now() };
        try {
          await runtime2.appendEvents(sessionId, [
            { type: "timeline_report", data: { report } }
          ]);
          retryMap.delete(0);
          await runtime2.publishState(sessionId);
        } catch (error) {
          const prev = retryMap.get(0);
          retryMap.set(0, nextRetryEntry(Date.now(), prev));
          runtime2.warn(
            "failed to append level 0 Timeline report:",
            error instanceof Error ? error.message : error
          );
        }
      } else {
        const prev = retryMap.get(0);
        retryMap.set(0, nextRetryEntry(Date.now(), prev));
        try {
          await runtime2.appendEvents(sessionId, [
            {
              type: "timeline_failure",
              data: { reportId: plan0.draft.id, message: failure }
            }
          ]);
          await runtime2.publishState(sessionId);
        } catch (error) {
          runtime2.warn(
            "failed to append Timeline report failure:",
            error instanceof Error ? error.message : error
          );
        }
      }
      void state;
    });
  }
  for (let level = 1; level < periods.length; level++) {
    const now0 = Date.now();
    let plan = null;
    await runtime2.withSessionLock(sessionId, async () => {
      const state = await runtime2.ensureState(sessionId);
      const retry = retryMap.get(level);
      if (now0 < (retry?.retryAt ?? 0)) return;
      const children = rollupBatch(
        state.view.reports,
        level,
        periods[level],
        policy,
        now0
      );
      if (children.length === 0) return;
      const hasModelChild = children.some((c) => c.source === "model");
      let snapshot = null;
      if (hasModelChild) {
        snapshot = await getSnapshot(state);
        if (!snapshot) return;
      }
      const first = children[0];
      const last = children[children.length - 1];
      const childPeriod = periods[level - 1];
      let combined = [];
      let rangesOk = true;
      for (const child of children) {
        const ranges2 = reportRanges(child, state.activity);
        if (ranges2 == null) {
          rangesOk = false;
          break;
        }
        combined.push(...ranges2);
      }
      const ranges = rangesOk ? mergeRanges(combined) : null;
      const draft = {
        id: newId("report", null),
        level,
        start: first.start,
        end: last.end,
        policy,
        children: children.map((c) => c.id),
        source: hasModelChild ? "model" : "no-activity",
        toolCount: children.reduce((sum, c) => sum + (c.toolCount ?? 0), 0),
        covered: last.covered,
        contextSeq: last.contextSeq,
        workMs: children.reduce(
          (sum, c) => sum + (c.workMs ?? childPeriod),
          0
        ),
        summary: {
          progress: [noActivityText(language)],
          uncertainties: [],
          userActions: []
        }
      };
      if (ranges != null) draft.ranges = ranges;
      plan = {
        draft,
        hasModelChild,
        children,
        snapshot
      };
    });
    if (!plan) continue;
    let summary = plan.draft.summary;
    let failure = null;
    if (plan.hasModelChild) {
      try {
        summary = await summarizeReport(
          runtime2,
          sessionId,
          plan.draft,
          plan.snapshot,
          plan.children,
          null,
          settings,
          language
        );
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    let stopAfter = false;
    await runtime2.withSessionLock(sessionId, async () => {
      await runtime2.ensureState(sessionId);
      if (failure == null) {
        const report = { ...plan.draft, summary, createdAt: Date.now() };
        try {
          await runtime2.appendEvents(sessionId, [
            { type: "timeline_report", data: { report } }
          ]);
          retryMap.delete(level);
          await runtime2.publishState(sessionId);
        } catch (error) {
          const prev = retryMap.get(level);
          retryMap.set(level, nextRetryEntry(Date.now(), prev));
          runtime2.warn(
            `failed to append level ${level} Timeline report:`,
            error instanceof Error ? error.message : error
          );
        }
      } else {
        const prev = retryMap.get(level);
        retryMap.set(level, nextRetryEntry(Date.now(), prev));
        try {
          await runtime2.appendEvents(sessionId, [
            {
              type: "timeline_failure",
              data: { reportId: plan.draft.id, message: failure }
            }
          ]);
          await runtime2.publishState(sessionId);
        } catch (error) {
          runtime2.warn(
            "failed to append Timeline rollup failure:",
            error instanceof Error ? error.message : error
          );
        }
        stopAfter = true;
      }
    });
    if (stopAfter) break;
  }
}
async function runReportCycle(runtime2) {
  if (runtime2.reportRunning) return;
  runtime2.reportRunning = true;
  try {
    const settings = await runtime2.getSettings();
    if (!isEnabled(settings) || !isReportsEnabled(settings)) return;
    let sessions = [];
    try {
      const res = await runtime2.host.sessions.loaded();
      sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    } catch (error) {
      runtime2.warn(
        "failed to list loaded sessions for reports:",
        error instanceof Error ? error.message : error
      );
      return;
    }
    for (const entry of sessions) {
      const sessionId = typeof entry === "string" ? entry : typeof entry?.sessionId === "string" ? entry.sessionId : null;
      if (!sessionId) continue;
      try {
        await checkSessionReports(runtime2, sessionId);
      } catch (error) {
        runtime2.warn(
          `Timeline report check failed for session ${sessionId}:`,
          error instanceof Error ? error.message : error
        );
      }
    }
  } finally {
    runtime2.reportRunning = false;
  }
}
function startReportScheduler(runtime2, intervalMs = REPORT_CHECK_INTERVAL_MS) {
  runtime2.reportCheckRunner = () => runReportCycle(runtime2);
  const timer = setInterval(() => {
    runtime2.triggerReportCheck();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  let stopped = false;
  return function stopReportScheduler() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (runtime2.reportCheckRunner) runtime2.reportCheckRunner = null;
  };
}

// plugins/timeline/src/index.mjs
var runtime = null;
var stopReports = null;
function getRuntime(ctx) {
  if (!runtime) {
    runtime = createRuntime(ctx.host, {
      log: ctx.log,
      warn: ctx.warn,
      error: ctx.error
    });
    stopReports = startReportScheduler(runtime);
  }
  return runtime;
}
async function beforeTurn(ctx) {
  const rt = getRuntime(ctx);
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
  if (!sessionId) return {};
  try {
    return await rt.withSessionLock(sessionId, async () => {
      const state = await rt.ensureState(sessionId);
      const settings = await rt.getSettings();
      const stale = rt.getStaleSteps(sessionId);
      const reminder = buildTimelineTurnReminder(
        state.view,
        stale,
        effectiveReminderIterations(settings),
        ctx.includePlanSnapshot === true
      );
      rt.incrementStaleSteps(sessionId);
      return reminder ? { reminder } : {};
    });
  } catch (error) {
    rt.warn(
      "beforeTurn failed:",
      error instanceof Error ? error.message : error
    );
    return {};
  }
}
var toolHandler = (ctx) => handleTimelineTool(getRuntime(ctx), ctx);
var handlers = {
  deactivate() {
    stopReports?.();
    stopReports = null;
  },
  commands: {},
  tools: {
    timeline_tree: toolHandler,
    timeline_task_create: toolHandler,
    timeline_task_update: toolHandler,
    timeline_pull: toolHandler,
    timeline_read: toolHandler,
    timeline_reply: toolHandler
  },
  hooks: {
    beforeTurn
  },
  ui: {
    call: (ctx) => handleUiCall(getRuntime(ctx), ctx)
  },
  events: {
    onEvent: (ctx) => {
      try {
        getRuntime(ctx).triggerReportCheck();
      } catch {
      }
    }
  }
};
runService(handlers);
