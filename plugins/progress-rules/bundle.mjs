// packages/extension-sdk/src/index.js
import { format } from "node:util";
import { createInterface } from "node:readline";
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
  timeoutMs: 3e4,
  perPluginConcurrency: 2,
  totalConcurrency: 4
});
var MAX_DATA_DEPTH = 64;
var PROTOCOL_PREFIX = "[pragent-extension-sdk]";
var ResultError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ResultError";
  }
};
var CommandError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "CommandError";
  }
};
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
async function runService(handlers2) {
  if (!isPlainObject(handlers2)) {
    protocolFailure("\u670D\u52A1\u5904\u7406\u5668\u914D\u7F6E\u65E0\u6548");
    return;
  }
  const pending = /* @__PURE__ */ new Map();
  let nextHostRequestId = 1;
  const writeLineSafe = (value) => new Promise((resolve, reject) => {
    let line;
    try {
      line = JSON.stringify(value);
    } catch {
      reject(new Error("\u65E0\u6CD5\u7F16\u7801\u54CD\u5E94"));
      return;
    }
    if (Buffer.byteLength(line, "utf8") + 1 > 16 * 1024 * 1024) {
      reject(new Error("\u54CD\u5E94\u8D85\u8FC7 16 MiB"));
      return;
    }
    process.stdout.write(`${line}
`, (error) => error ? reject(error) : resolve());
  });
  const callHost = (method, params = {}) => {
    if (typeof method !== "string" || method.length === 0) {
      return Promise.reject(new Error("host method \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32"));
    }
    const id = nextHostRequestId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      writeLineSafe({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        pending.delete(id);
        reject(error);
      });
    });
  };
  const log = makeLogger("log");
  const warn = makeLogger("warn");
  const errorLogger = makeLogger("error");
  const host = createHostApi(callHost);
  const baseContext = { host, log, warn, error: errorLogger };
  const respond = (id, result) => {
    void writeLineSafe({ jsonrpc: "2.0", id, result }).catch((error) => errorLogger(error));
  };
  const respondError = (id, code, message) => {
    const safe = String(message ?? "\u63D2\u4EF6\u6267\u884C\u5931\u8D25").slice(0, 4096);
    void writeLineSafe({ jsonrpc: "2.0", id, error: { code, message: safe } }).catch(
      (err) => errorLogger(err)
    );
  };
  const handleHostRequest = async (id, method, params) => {
    try {
      if (!isPlainObject(params)) {
        respondError(id, -32602, "params \u5FC5\u987B\u662F\u5BF9\u8C61");
        return;
      }
      if (method === "command/run") {
        const handler = resolveServiceCommandHandler(handlers2, params.command);
        const context = {
          ...baseContext,
          command: params.command,
          commandId: stripCommandNamespace(params.command),
          args: typeof params.args === "string" ? params.args : "",
          inputs: Object.freeze(isPlainObject(params.inputs) ? { ...params.inputs } : {}),
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0
        };
        const result = normalizeResult(await handler(context));
        respond(id, result);
        return;
      }
      if (method === "tool/call") {
        const tool = typeof params.tool === "string" ? params.tool : "";
        const handler = (isPlainObject(handlers2.tools) && typeof handlers2.tools[tool] === "function" ? handlers2.tools[tool] : void 0) ?? (typeof handlers2.tool === "function" ? handlers2.tool : void 0) ?? (typeof handlers2.fallback === "function" ? handlers2.fallback : void 0);
        if (!handler) {
          respondError(id, -32602, `\u672A\u77E5\u5DE5\u5177 ${tool}`);
          return;
        }
        const result = await handler({
          ...baseContext,
          tool,
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
          toolCallId: typeof params.toolCallId === "string" ? params.toolCallId : void 0,
          arguments: isPlainObject(params.arguments) ? params.arguments : {}
        });
        const normalized = result === void 0 ? {} : result;
        if (!isPlainObject(normalized)) {
          throw new ResultError("\u5DE5\u5177\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
        }
        assertJsonValue(normalized, /* @__PURE__ */ new Set(), 0);
        respond(id, normalized);
        return;
      }
      if (method === "hook/beforeTurn") {
        const handler = handlers2.hooks && typeof handlers2.hooks.beforeTurn === "function" ? handlers2.hooks.beforeTurn : typeof handlers2.beforeTurn === "function" ? handlers2.beforeTurn : void 0;
        if (!handler) {
          respond(id, {});
          return;
        }
        const result = await handler({
          ...baseContext,
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
          includePlanSnapshot: params.includePlanSnapshot === true
        });
        const normalized = result === void 0 ? {} : result;
        if (!isPlainObject(normalized)) {
          throw new ResultError("\u94A9\u5B50\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
        }
        assertJsonValue(normalized, /* @__PURE__ */ new Set(), 0);
        respond(id, normalized);
        return;
      }
      if (method === "hook/requestContext") {
        const handler = handlers2.hooks && typeof handlers2.hooks.requestContext === "function" ? handlers2.hooks.requestContext : typeof handlers2.requestContext === "function" ? handlers2.requestContext : void 0;
        if (!handler) {
          respond(id, {});
          return;
        }
        const result = await handler({
          ...baseContext,
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
          runId: typeof params.runId === "string" ? params.runId : void 0,
          isSubagent: params.isSubagent === true
        });
        const normalized = result === void 0 ? {} : result;
        if (!isPlainObject(normalized)) {
          throw new ResultError("\u94A9\u5B50\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
        }
        assertJsonValue(normalized, /* @__PURE__ */ new Set(), 0);
        respond(id, normalized);
        return;
      }
      if (method === "hook/afterStep") {
        const handler = handlers2.hooks && typeof handlers2.hooks.afterStep === "function" ? handlers2.hooks.afterStep : typeof handlers2.afterStep === "function" ? handlers2.afterStep : void 0;
        if (!handler) {
          respond(id, {});
          return;
        }
        const toolCalls = Array.isArray(params.toolCalls) ? params.toolCalls.filter(isPlainObject).map((call) => ({
          id: typeof call.id === "string" ? call.id : "",
          name: typeof call.name === "string" ? call.name : ""
        })) : [];
        const result = await handler({
          ...baseContext,
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
          runId: typeof params.runId === "string" ? params.runId : void 0,
          isSubagent: params.isSubagent === true,
          hasText: params.hasText === true,
          hasToolCalls: params.hasToolCalls === true,
          toolCalls,
          stopReason: typeof params.stopReason === "string" ? params.stopReason : void 0
        });
        const normalized = result === void 0 ? {} : result;
        if (!isPlainObject(normalized)) {
          throw new ResultError("\u94A9\u5B50\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
        }
        assertJsonValue(normalized, /* @__PURE__ */ new Set(), 0);
        respond(id, normalized);
        return;
      }
      if (method === "ui/call") {
        const handler = handlers2.ui && typeof handlers2.ui.call === "function" ? handlers2.ui.call : typeof handlers2.uiCall === "function" ? handlers2.uiCall : void 0;
        if (!handler) {
          respondError(id, -32602, "\u63D2\u4EF6\u672A\u5B9E\u73B0 ui/call");
          return;
        }
        const result = await handler({
          ...baseContext,
          sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
          method: typeof params.method === "string" ? params.method : "",
          params: isPlainObject(params.params) ? params.params : params.params ?? {}
        });
        const normalized = result === void 0 ? null : result;
        assertJsonValue(normalized, /* @__PURE__ */ new Set(), 0);
        respond(id, normalized);
        return;
      }
      respondError(id, -32602, `\u672A\u77E5\u65B9\u6CD5 ${method}`);
    } catch (error) {
      const message = error instanceof CommandError || error instanceof ResultError ? error.message : error instanceof Error ? String(error.message).slice(0, 1e3) : "\u63D2\u4EF6\u6267\u884C\u5931\u8D25";
      respondError(id, error instanceof CommandError ? -32602 : -32603, message);
    }
  };
  const handleEvent = async (params) => {
    const handler = handlers2.events && typeof handlers2.events.onEvent === "function" ? handlers2.events.onEvent : typeof handlers2.onEvent === "function" ? handlers2.onEvent : void 0;
    if (!handler) return;
    try {
      await handler({
        ...baseContext,
        event: typeof params.event === "string" ? params.event : "",
        sessionId: typeof params.sessionId === "string" ? params.sessionId : void 0,
        payload: params.payload ?? null
      });
    } catch (error) {
      errorLogger("event handler failed:", error instanceof Error ? error.message : error);
    }
  };
  const handleLine = async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      errorLogger("invalid JSON input");
      return;
    }
    if (!isPlainObject(message) || message.jsonrpc !== "2.0") return;
    if (typeof message.method === "string") {
      if (Object.hasOwn(message, "id") && message.id !== void 0 && message.id !== null) {
        void handleHostRequest(message.id, message.method, message.params ?? {});
      } else {
        void handleEvent(isPlainObject(message.params) ? message.params : {});
      }
      return;
    }
    if (Object.hasOwn(message, "id")) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(String(message.error.message ?? "\u5BBF\u4E3B\u8C03\u7528\u5931\u8D25")));
      } else {
        entry.resolve(message.result ?? null);
      }
    }
  };
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  reader.on("line", (line) => {
    if (line.trim().length === 0) return;
    void handleLine(line);
  });
  await new Promise((resolve) => reader.on("close", resolve));
  for (const entry of pending.values()) {
    entry.reject(new Error("host connection closed"));
  }
  pending.clear();
  process.exitCode = 0;
}
function resolveServiceCommandHandler(handlers2, command) {
  if (isPlainObject(handlers2.commands)) {
    if (typeof handlers2.commands[command] === "function") {
      return handlers2.commands[command];
    }
    if (typeof handlers2.command === "function") {
      return handlers2.command;
    }
    if (typeof handlers2.fallback === "function") return handlers2.fallback;
    throw new CommandError("\u672A\u77E5\u547D\u4EE4");
  }
  if (typeof handlers2.command === "function") return handlers2.command;
  throw new CommandError("\u672A\u77E5\u547D\u4EE4");
}
function createHostApi(callHost) {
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
      complete: (sessionId, params) => callHost("llm/complete", { sessionId, ...params })
    },
    ui: {
      publish: (panelId, sessionId, payload) => callHost("ui/publish", { panelId, sessionId, payload })
    },
    settings: {
      get: () => callHost("settings/get", {}),
      set: (settings) => callHost("settings/set", { settings })
    },
    workspace: {
      readText: (sessionId, path, maxBytes) => callHost("workspace/read-text", { sessionId, path, maxBytes })
    }
  };
}

// plugins/progress-rules/src/constants.mjs
var DEFAULT_EVERY_STEPS = 15;
var DEFAULT_TEXT = `## \u8FC7\u7A0B\u7EAA\u5F8B\uFF08\u4F18\u5148\u4E8E\u5176\u4ED6\u98CE\u683C\u504F\u597D\uFF09

1. \u957F\u7A0B\u4EFB\u52A1\u5FC5\u987B\u9010\u6B65\u901A\u62A5\uFF1A\u6BCF\u5B8C\u6210\u4E00\u4E2A\u660E\u786E\u6B65\u9AA4\u6216\u7ED3\u675F\u4E00\u8F6E\u63A2\u7D22\u540E\uFF0C\u5728\u53D1\u8D77\u4E0B\u4E00\u6B21\u5DE5\u5177\u8C03\u7528\u524D\uFF0C\u5148\u7528 1\u20133 \u53E5\u6B63\u6587\u8BF4\u660E\u521A\u505A\u4E86\u4EC0\u4E48\u3001\u5F97\u5230\u4EC0\u4E48\u7ED3\u8BBA\u3001\u4E0B\u4E00\u6B65\u505A\u4EC0\u4E48\u3002\u4E0D\u8981\u628A\u591A\u4E2A\u6B65\u9AA4\u6512\u5230\u6700\u540E\u4E00\u6B21\u6027\u6C47\u62A5\uFF0C\u4E5F\u4E0D\u8981\u7528\u5DE5\u5177\u8C03\u7528\u4EE3\u66FF\u901A\u62A5\uFF1B\u540C\u4E00\u6B21\u8BFB\u53D6\u5185\u7684\u5C0F\u6B65\u9AA4\u53EF\u4EE5\u5408\u5E76\u8FDB\u540C\u4E00\u6BB5\u901A\u62A5\u3002
2. \u4E0D\u786E\u5B9A\u5C31\u95EE\uFF0C\u4E0D\u8981\u731C\uFF1A\u9700\u6C42\u6709\u6B67\u4E49\u3001\u9700\u8981\u7528\u6237\u504F\u597D\u6216\u4E1A\u52A1\u80CC\u666F\u3001\u6216\u5173\u952E\u4E8B\u5B9E\u67E5\u4E0D\u5230\u4E14\u731C\u9519\u4EE3\u4EF7\u9AD8\u65F6\uFF0C\u5148\u8C03\u7528 \`ask_user\` \u63D0\u51FA\u4E00\u4E2A\u805A\u7126\u7684\u95EE\u9898\uFF08\u9644\u53EF\u9009\u9879\u4E0E\u63A8\u8350\uFF09\u3002
3. \u8FDE\u7EED\u53EA\u8C03\u7528\u5DE5\u5177\u800C\u4E0D\u8F93\u51FA\u6B63\u6587\u7684\u6B65\u9AA4\u8FBE\u5230\u9608\u503C\u540E\uFF0C\u8FD0\u884C\u65F6\u4F1A\u6CE8\u5165\u63D0\u9192\uFF1B\u5F00\u542F\u786C\u95F8\u65F6\uFF0C\u540E\u7EED\u5DE5\u5177\u8C03\u7528\u4F1A\u76F4\u63A5\u5931\u8D25\u5E76\u8FD4\u56DE Error\u3002\u770B\u5230\u5931\u8D25\u5148\u8865 1\u20133 \u53E5\u6B63\u6587\uFF0C\u518D\u91CD\u65B0\u53D1\u8D77\u90A3\u6B21\u8C03\u7528\u3002`;
var DEFAULT_REMINDER = "<progress-reminder>\u8FC7\u7A0B\u7EAA\u5F8B\uFF1A\u4F60\u5DF2\u8FDE\u7EED\u591A\u6B65\u53EA\u8C03\u7528\u5DE5\u5177\u800C\u6CA1\u6709\u8F93\u51FA\u6B63\u6587\u3002\u73B0\u5728\u5148\u7528 1\u20133 \u53E5\u6B63\u6587\u8BF4\u660E\u521A\u505A\u4E86\u4EC0\u4E48\u3001\u5F97\u5230\u4EC0\u4E48\u7ED3\u8BBA\u3001\u4E0B\u4E00\u6B65\u505A\u4EC0\u4E48\uFF0C\u7136\u540E\u518D\u7EE7\u7EED\u5DE5\u5177\u8C03\u7528\u3002</progress-reminder>";
var DEFAULT_GATE_MESSAGE = "\u8FC7\u7A0B\u7EAA\u5F8B\uFF1A\u4F60\u5DF2\u8FDE\u7EED\u591A\u6B65\u53EA\u8C03\u7528\u5DE5\u5177\u800C\u6CA1\u6709\u8F93\u51FA\u6B63\u6587\uFF0C\u672C\u6B21\u5DE5\u5177\u8C03\u7528\u672A\u6267\u884C\u3002\u5148\u8F93\u51FA 1\u20133 \u53E5\u6B63\u6587\uFF08\u521A\u505A\u4E86\u4EC0\u4E48\u3001\u5F97\u5230\u4EC0\u4E48\u7ED3\u8BBA\u3001\u4E0B\u4E00\u6B65\u505A\u4EC0\u4E48\uFF09\uFF0C\u518D\u91CD\u65B0\u53D1\u8D77\u672C\u6B21\u8C03\u7528\u3002";
var DEFAULT_SETTINGS = Object.freeze({
  everySteps: DEFAULT_EVERY_STEPS,
  nudge: true,
  failOnSilent: false,
  reminder: DEFAULT_REMINDER,
  gateMessage: DEFAULT_GATE_MESSAGE,
  text: DEFAULT_TEXT
});
function defaultSettings() {
  return { ...DEFAULT_SETTINGS };
}

// plugins/progress-rules/src/settings.mjs
var MAX_TEXT_CHARS = 64 * 1024;
var SETTINGS_KEYS = ["everySteps", "nudge", "failOnSilent", "reminder", "gateMessage", "text"];
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function clampEverySteps(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(50, Math.max(1, Math.trunc(num)));
}
function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject2(raw)) return base;
  if (raw.everySteps !== void 0) {
    base.everySteps = clampEverySteps(raw.everySteps, base.everySteps);
  }
  if (typeof raw.nudge === "boolean") base.nudge = raw.nudge;
  if (typeof raw.failOnSilent === "boolean") base.failOnSilent = raw.failOnSilent;
  for (const key of ["reminder", "gateMessage", "text"]) {
    if (typeof raw[key] === "string") base[key] = raw[key];
  }
  return base;
}
function invalid(field, detail) {
  return new Error(`Invalid progress rule setting \`${field}\`: ${detail}`);
}
function validateField(field, value) {
  switch (field) {
    case "everySteps":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer.");
      }
      if (value < 1 || value > 50) {
        throw invalid(field, "must be between 1 and 50.");
      }
      return value;
    case "nudge":
    case "failOnSilent":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    case "reminder":
    case "gateMessage":
    case "text":
      if (typeof value !== "string") throw invalid(field, "must be a string.");
      if (Array.from(value).length > MAX_TEXT_CHARS) {
        throw invalid(field, `must be at most ${MAX_TEXT_CHARS} characters.`);
      }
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
    next[key] = value === null ? DEFAULT_SETTINGS[key] : validateField(key, value);
  }
  return normalizeStoredSettings(next);
}
function effectiveEverySteps(settings) {
  return clampEverySteps(settings?.everySteps, DEFAULT_SETTINGS.everySteps);
}
function effectiveReminder(settings) {
  const value = typeof settings?.reminder === "string" ? settings.reminder : DEFAULT_SETTINGS.reminder;
  return value.trim();
}
function effectiveGateMessage(settings) {
  const value = typeof settings?.gateMessage === "string" ? settings.gateMessage : DEFAULT_SETTINGS.gateMessage;
  return value.trim();
}
function effectiveText(settings) {
  const value = typeof settings?.text === "string" ? settings.text : DEFAULT_SETTINGS.text;
  return value.trim();
}
function isNudgeEnabled(settings) {
  return settings?.nudge !== false && effectiveReminder(settings).length > 0;
}
function isGateEnabled(settings) {
  return settings?.failOnSilent === true && effectiveGateMessage(settings).length > 0;
}

// plugins/progress-rules/src/rules.mjs
var GATE_EXEMPT_TOOLS = ["ask_user"];
function isGateExempt(name) {
  return typeof name === "string" && GATE_EXEMPT_TOOLS.some((exempt) => exempt.toLowerCase() === name.toLowerCase());
}
function createTracker() {
  return { silentSteps: 0, nudged: false };
}
function recordStep(tracker, silent, hasToolCalls) {
  if (!silent) {
    tracker.silentSteps = 0;
    tracker.nudged = false;
  } else if (hasToolCalls) {
    tracker.silentSteps = Math.min(4294967295, tracker.silentSteps + 1);
  }
}
function takeReminder(tracker, settings) {
  if (!isNudgeEnabled(settings)) return null;
  if (tracker.silentSteps < effectiveEverySteps(settings) || tracker.nudged) return null;
  tracker.nudged = true;
  return effectiveReminder(settings);
}
function shouldGate(tracker, settings) {
  return isGateEnabled(settings) && tracker.silentSteps >= effectiveEverySteps(settings) && (tracker.nudged || !isNudgeEnabled(settings));
}
function markGated(tracker) {
  tracker.silentSteps = 0;
  tracker.nudged = false;
}
function promptSectionFor(settings, isSubagent) {
  return isSubagent ? "" : effectiveText(settings);
}
function gateFailureMessage(settings) {
  return effectiveGateMessage(settings);
}

// plugins/progress-rules/src/runtime.mjs
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function trackerKey(ctx) {
  if (typeof ctx.runId === "string" && ctx.runId) return ctx.runId;
  if (typeof ctx.sessionId === "string" && ctx.sessionId) return ctx.sessionId;
  return "default";
}
function createRuntime(host, loggers = {}) {
  const warn = loggers.warn ?? (() => {
  });
  const trackers = /* @__PURE__ */ new Map();
  let settingsCache = null;
  let settingsPromise = null;
  async function getSettings() {
    if (settingsCache) return settingsCache;
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          const res = await host.settings.get();
          const raw = isPlainObject3(res) && Object.hasOwn(res, "settings") ? res.settings : isPlainObject3(res) ? res : {};
          settingsCache = normalizeStoredSettings(raw);
          return settingsCache;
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
    const raw = isPlainObject3(res) && Object.hasOwn(res, "settings") ? res.settings : res;
    settingsCache = normalizeStoredSettings(isPlainObject3(raw) ? raw : next);
    return settingsCache;
  }
  function trackerFor(ctx) {
    const key = trackerKey(ctx);
    let tracker = trackers.get(key);
    if (!tracker) {
      tracker = createTracker();
      trackers.set(key, tracker);
    }
    return tracker;
  }
  async function requestContext(ctx) {
    const settings = await getSettings();
    const tracker = trackerFor(ctx);
    const reminder = takeReminder(tracker, settings);
    const systemPrompt = promptSectionFor(settings, ctx.isSubagent === true);
    const result = {};
    if (systemPrompt) result.systemPrompt = systemPrompt;
    if (reminder) result.reminder = reminder;
    return result;
  }
  async function afterStep(ctx) {
    const settings = await getSettings();
    const tracker = trackerFor(ctx);
    const hasText = ctx.hasText === true;
    const hasToolCalls = ctx.hasToolCalls === true;
    recordStep(tracker, !hasText, hasToolCalls);
    if (!hasToolCalls || ctx.isSubagent === true) return {};
    const toolCalls = Array.isArray(ctx.toolCalls) ? ctx.toolCalls : [];
    const gateApplicable = toolCalls.every((call) => !isGateExempt(call?.name));
    if (!gateApplicable || !shouldGate(tracker, settings)) return {};
    const message = gateFailureMessage(settings);
    markGated(tracker);
    return message ? { blockTools: { message } } : {};
  }
  function handleEvent(ctx) {
    if (ctx.event !== "run/finished" && ctx.event !== "run/started") return;
    const payload = isPlainObject3(ctx.payload) ? ctx.payload : {};
    if (typeof payload.runId === "string" && payload.runId) {
      trackers.delete(payload.runId);
    }
  }
  async function handleUiCall(ctx) {
    const method = typeof ctx.method === "string" ? ctx.method : "";
    const params = isPlainObject3(ctx.params) ? ctx.params : {};
    if (method === "getSettings") {
      return { settings: await getSettings() };
    }
    if (method === "saveSettings") {
      try {
        return { settings: await saveSettings(params.settings ?? {}) };
      } catch (error) {
        warn("saveSettings failed:", error instanceof Error ? error.message : error);
        throw error;
      }
    }
    throw new Error(`Unknown UI method: ${method}`);
  }
  return {
    getSettings,
    saveSettings,
    requestContext,
    afterStep,
    handleEvent,
    handleUiCall
  };
}

// plugins/progress-rules/src/index.mjs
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
  commands: {},
  tools: {},
  hooks: {
    requestContext: (ctx) => getRuntime(ctx).requestContext(ctx),
    afterStep: (ctx) => getRuntime(ctx).afterStep(ctx)
  },
  ui: {
    call: (ctx) => getRuntime(ctx).handleUiCall(ctx)
  },
  events: {
    onEvent: (ctx) => {
      try {
        getRuntime(ctx).handleEvent(ctx);
      } catch {
      }
    }
  }
};
runService(handlers);
