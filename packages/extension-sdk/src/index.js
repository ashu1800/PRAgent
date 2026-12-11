/**
 * @pragent/extension-sdk
 *
 * PRAgent starts one fresh Node.js child process per user-invoked plugin
 * command. The host writes exactly one JSON-RPC 2.0 request line to stdin:
 *
 *   {"jsonrpc":"2.0","id":1,"method":"command/run",
 *    "params":{"command":"<commandId>","args":"<raw text>","inputs":{"k":"v"}}}
 *
 * The SDK writes exactly one JSON-RPC response line to stdout and nothing
 * else. Logs must go to stderr. Business errors are returned as a JSON-RPC
 * error response with exit code 0; malformed transport input exits non-zero
 * with empty stdout and one short diagnostic line on stderr.
 */

import { format } from "node:util";

/** Host/plugin API version accepted by PRAgent's manifest validator. */
export const PLUGIN_API_VERSION = 1;
/** Fixed manifest filename, relative to the selected plugin directory. */
export const PLUGIN_MANIFEST_FILE = "plugin.json";
/** Fixed prebundled entry filename, relative to the selected plugin directory. */
export const PLUGIN_BUNDLE_FILE = "bundle.mjs";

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
  timeoutMs: 30_000,
  perPluginConcurrency: 2,
  totalConcurrency: 4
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

class CommandError extends Error {
  constructor(message) {
    super(message);
    this.name = "CommandError";
  }
}

/**
 * Run the plugin entry point. Reads one command request from stdin, invokes
 * the matching handler, writes one JSON-RPC response to stdout, and returns.
 *
 * @param {Function | {run?: Function, commands?: Record<string, Function>, fallback?: Function}} handlers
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
    const result = await invokeHandler(handlers, request.params);
    response = { jsonrpc: "2.0", id: 1, result };
  } catch (error) {
    response = {
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: error instanceof CommandError ? -32602 : -32603,
        message: error instanceof CommandError || error instanceof ResultError
          ? error.message
          : "插件执行失败"
      }
    };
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

  const { command, args, inputs } = message.params;

  if (typeof command !== "string" || command.length === 0) {
    throw new ProtocolError("params.command 必须是非空字符串");
  }
  if (command.length > LIMITS.requestCommandChars) {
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
    params: {
      command,
      args,
      inputs: safeInputs
    }
  };
}

async function invokeHandler(handlers, params) {
  const handler = resolveHandler(handlers, params.command);
  const context = {
    command: params.command,
    commandId: stripCommandNamespace(params.command),
    args: params.args,
    inputs: Object.freeze(params.inputs),
    log: makeLogger("log"),
    warn: makeLogger("warn"),
    error: makeLogger("error")
  };

  let rawResult;
  try {
    rawResult = await handler(context);
  } catch {
    // Never forward a handler stack, error message, or environment-derived
    // text to the host. Developers can log explicit diagnostics to stderr.
    throw new Error("handler failed");
  }

  return normalizeResult(rawResult);
}

function resolveHandler(handlers, command) {
  if (typeof handlers === "function") {
    return handlers;
  }
  if (!isPlainObject(handlers)) {
    throw new Error("invalid handlers");
  }

  if (Object.hasOwn(handlers, "commands") && handlers.commands !== undefined) {
    if (!isPlainObject(handlers.commands)) {
      throw new Error("invalid commands map");
    }
    const candidates = [command, stripCommandNamespace(command)];
    for (const candidate of candidates) {
      if (
        Object.hasOwn(handlers.commands, candidate) &&
        typeof handlers.commands[candidate] === "function"
      ) {
        return handlers.commands[candidate];
      }
    }
    if (Object.hasOwn(handlers, "fallback") && typeof handlers.fallback === "function") {
      return handlers.fallback;
    }
    throw new CommandError("未知命令");
  }

  if (Object.hasOwn(handlers, "run") && typeof handlers.run === "function") {
    return handlers.run;
  }

  throw new Error("no handler");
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
        code: -32603,
        message: "插件返回结果超过 1 MiB"
      }
    });
  }
  return line;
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
