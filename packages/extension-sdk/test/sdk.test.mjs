import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LIMITS,
  PLUGIN_API_VERSION,
  PLUGIN_BUNDLE_FILE,
  PLUGIN_MANIFEST_FILE
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const commandsFixture = path.join(here, "fixtures", "commands-plugin.mjs");
const functionFixture = path.join(here, "fixtures", "function-handler.mjs");

function request(params, overrides = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "command/run",
    params,
    ...overrides
  };
}

function runRaw(input, fixture = commandsFixture) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("plugin child timed out"));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function run(params, fixture = commandsFixture) {
  return runRaw(`${JSON.stringify(request(params))}\n`, fixture);
}

function parseSingleResponse(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.endsWith("\n"), true);
  const line = result.stdout.slice(0, -1);
  assert.doesNotMatch(line, /[\r\n]/);
  return JSON.parse(line);
}

describe("@pragent/extension-sdk wire contract", () => {
  it("runs a command and returns message, prompt and data", async () => {
    const result = await run({
      command: "greet",
      args: "世界",
      inputs: { name: "PRAgent" }
    });
    assert.deepEqual(parseSingleResponse(result), {
      jsonrpc: "2.0",
      id: 1,
      result: {
        message: "hello 世界",
        prompt: "prompt:PRAgent",
        data: {
          command: "greet",
          args: "世界",
          inputs: { name: "PRAgent" }
        }
      }
    });
    assert.match(result.stderr, /\[pragent-extension-sdk\] log: greet handled/);
  });

  it("accepts no terminator, LF or CRLF and counts the actual UTF-8 bytes", async () => {
    const payload = JSON.stringify(request({ command: "greet", args: "世界", inputs: {} }));
    for (const ending of ["", "\n", "\r\n"]) {
      const bytes = Buffer.byteLength(payload + ending);
      const result = await runRaw(`${payload}${" ".repeat(LIMITS.requestLineBytes - bytes)}${ending}`);
      assert.equal(parseSingleResponse(result).result.message, "hello 世界");
    }
  });

  it("dispatches a namespaced command to the short command id", async () => {
    const result = await run({
      command: "/plugin:demo:greet",
      args: "ns",
      inputs: {}
    });
    const response = parseSingleResponse(result);
    assert.equal(response.result.message, "hello ns");
    assert.equal(response.result.data.command, "/plugin:demo:greet");
  });

  it("supports the single-function handler form", async () => {
    const result = await run(
      { command: "anything", args: "free", inputs: { name: "n" } },
      functionFixture
    );
    assert.deepEqual(parseSingleResponse(result).result, {
      message: "function:free",
      data: { name: "n" }
    });
  });

  it("treats an undefined handler result as an empty result", async () => {
    const result = await run({ command: "empty", args: "", inputs: {} });
    assert.deepEqual(parseSingleResponse(result).result, {});
  });

  it("returns a generic error without leaking handler details", async () => {
    const result = await run({ command: "boom", args: "", inputs: {} });
    const response = parseSingleResponse(result);
    assert.deepEqual(response, {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32603, message: "插件执行失败" }
    });
    assert.doesNotMatch(result.stdout, /secret-token|SECRET_STACK/);
    assert.doesNotMatch(result.stderr, /secret-token|SECRET_STACK/);
  });

  it("rejects a non-string prompt without echoing it", async () => {
    const result = await run({ command: "invalid", args: "", inputs: {} });
    const response = parseSingleResponse(result);
    assert.equal(response.error.code, -32603);
    assert.match(response.error.message, /result\.prompt/);
  });

  it("reports ill-formed Unicode before writing the response to the host", async () => {
    for (const field of ["message", "prompt", "value", "key"]) {
      const result = await run({ command: "unicode", args: field, inputs: {} });
      const { error } = parseSingleResponse(result);
      assert.equal(error?.code, -32603, result.stdout);
      assert.match(error.message, /UTF-16/);
    }
    const valid = await run({ command: "unicode", args: "valid", inputs: {} });
    assert.deepEqual(parseSingleResponse(valid).result, {
      message: "🙂", prompt: "𠮷", data: { "🙂": "𠮷" }
    });
  });

  it("rejects circular data", async () => {
    const result = await run({ command: "circular", args: "", inputs: {} });
    assert.match(parseSingleResponse(result).error.message, /循环引用/);
  });

  it("rejects an oversized message", async () => {
    const result = await run({ command: "big", args: "", inputs: {} });
    assert.match(parseSingleResponse(result).error.message, /超过 64 KiB/);
  });

  it("replaces a response over 1 MiB with a safe error", async () => {
    const result = await run({ command: "hugeData", args: "", inputs: {} });
    const response = parseSingleResponse(result);
    assert.deepEqual(response.error, {
      code: -32603,
      message: "插件返回结果超过 1 MiB"
    });
    assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 1024 * 1024);
  });

  it("returns -32602 for an undeclared command", async () => {
    const result = await run({ command: "missing", args: "", inputs: {} });
    const response = parseSingleResponse(result);
    assert.deepEqual(response.error, { code: -32602, message: "未知命令" });
  });

  it("does not treat Object.prototype names as command handlers", async () => {
    const result = await run({ command: "constructor", args: "", inputs: {} });
    const response = parseSingleResponse(result);
    assert.deepEqual(response.error, { code: -32602, message: "未知命令" });
  });
});

describe("@pragent/extension-sdk service mode", () => {
  const fixture = path.join(here, "fixtures", "service-plugin.mjs");

  function spawnService() {
    const child = spawn(process.execPath, [fixture], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => {});
    const lines = [];
    const waiters = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else lines.push(parsed);
      }
    });
    const nextMessage = () =>
      new Promise((resolve, reject) => {
        if (lines.length > 0) {
          resolve(lines.shift());
          return;
        }
        const timer = setTimeout(() => reject(new Error("timed out waiting for service message")), 5000);
        waiters.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    return { child, nextMessage, send };
  }

  it("dispatches tools, hooks, ui calls, and reverse host calls", async () => {
    const service = spawnService();
    try {
      service.send({ jsonrpc: "2.0", id: 1, method: "command/run", params: { command: "ping", args: "x", inputs: {} } });
      const ping = await service.nextMessage();
      assert.equal(ping.id, 1);
      assert.deepEqual(ping.result, { message: "pong:x" });

      service.send({ jsonrpc: "2.0", id: 2, method: "hook/beforeTurn", params: { sessionId: "s1", includePlanSnapshot: true } });
      const hook = await service.nextMessage();
      assert.equal(hook.id, 2);
      assert.deepEqual(hook.result, { reminder: "turn:s1:true" });

      service.send({ jsonrpc: "2.0", id: 5, method: "hook/requestContext", params: { sessionId: "s1", runId: "r1", isSubagent: false } });
      const requestContext = await service.nextMessage();
      assert.equal(requestContext.id, 5);
      assert.deepEqual(requestContext.result, { systemPrompt: "ctx:false", reminder: "ctxrem:r1" });

      service.send({
        jsonrpc: "2.0",
        id: 6,
        method: "hook/afterStep",
        params: {
          sessionId: "s1",
          runId: "r1",
          isSubagent: false,
          hasText: false,
          hasToolCalls: true,
          toolCalls: [{ id: "c1", name: "bash", ignored: true }]
        }
      });
      const afterStep = await service.nextMessage();
      assert.equal(afterStep.id, 6);
      assert.deepEqual(afterStep.result, { blockTools: { message: "blocked:bash" } });

      service.send({ jsonrpc: "2.0", id: 3, method: "ui/call", params: { sessionId: "s1", method: "echo", params: { a: 1 } } });
      const ui = await service.nextMessage();
      assert.equal(ui.id, 3);
      assert.deepEqual(ui.result, { method: "echo", params: { a: 1 } });

      service.send({ jsonrpc: "2.0", id: 4, method: "tool/call", params: { tool: "echo", sessionId: "s1", arguments: { n: 2 } } });
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.method, "session/info");
      assert.deepEqual(hostCall.params, { sessionId: "s1" });
      service.send({ jsonrpc: "2.0", id: hostCall.id, result: { sessionId: "s1", cwd: "/w" } });
      const tool = await service.nextMessage();
      assert.equal(tool.id, 4);
      assert.deepEqual(JSON.parse(tool.result.content[0].text), {
        args: { n: 2 },
        sessionId: "s1",
        info: { sessionId: "s1", cwd: "/w" }
      });
      assert.deepEqual(tool.result.details, { ok: true });
    } finally {
      service.child.stdin.end();
      service.child.kill();
    }
  });

  it("returns a JSON-RPC error for unknown service methods", async () => {
    const service = spawnService();
    try {
      service.send({ jsonrpc: "2.0", id: 7, method: "missing/method", params: {} });
      const response = await service.nextMessage();
      assert.equal(response.id, 7);
      assert.equal(response.error.code, -32602);
      assert.match(response.error.message, /未知方法/);
    } finally {
      service.child.stdin.end();
      service.child.kill();
    }
  });
});

describe("@pragent/extension-sdk protocol failures", () => {
  const payload = JSON.stringify(request({ command: "greet", args: "", inputs: {} }));
  const invalidCases = [
    ["invalid JSON", "{not json", /合法的 JSON/],
    ["wrong jsonrpc", `${JSON.stringify(request({ command: "greet", args: "", inputs: {} }, { jsonrpc: "1.0" }))}\n`, /jsonrpc/],
    ["string id", `${JSON.stringify(request({ command: "greet", args: "", inputs: {} }, { id: "1" }))}\n`, /id/],
    ["wrong method", `${JSON.stringify(request({ command: "greet", args: "", inputs: {} }, { method: "command/run2" }))}\n`, /method/],
    ["args array", `${JSON.stringify(request({ command: "greet", args: [], inputs: {} }))}\n`, /args/],
    ["missing inputs", `${JSON.stringify(request({ command: "greet", args: "" }))}\n`, /inputs/],
    ["input key with colon", `${JSON.stringify(request({ command: "greet", args: "", inputs: { "a:b": "v" } }))}\n`, /不支持的字符/],
    ["too many inputs", `${JSON.stringify(request({ command: "greet", args: "", inputs: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, "v"])) }))}\n`, /64 项/],
    ["input value too large", `${JSON.stringify(request({ command: "greet", args: "", inputs: { k: "x".repeat(16 * 1024 + 1) } }))}\n`, /单个值/],
    ["command too long", `${JSON.stringify(request({ command: "c".repeat(65), args: "", inputs: {} }))}\n`, /command/],
    ["two request lines", `${payload}\n${payload}\n`, /一行/],
    ["an extra blank line", `${payload}\n\n`, /一行/],
    ["a whitespace-only second line", `${payload}\r\n \t\r\n`, /一行/],
    ["a bare carriage return", `${payload}\r`, /一行/],
    ["non-JSON whitespace", `${payload}\u00a0\n`, /合法的 JSON/],
    ["over-limit padding", `${payload.padEnd(LIMITS.requestLineBytes)}\n`, /超过 64 KiB/],
    ["empty stdin", "", /stdin 为空/]
  ];

  for (const [name, input, expected] of invalidCases) {
    it(`fails closed on ${name}`, async () => {
      const result = await runRaw(input);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, expected);
    });
  }

  it("rejects a request line over 64 KiB without writing stdout", async () => {
    const payload = JSON.stringify(
      request({ command: "greet", args: "x".repeat(70 * 1024), inputs: {} })
    );
    const result = await runRaw(`${payload}\n`);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /超过 64 KiB/);
  });
});

describe("@pragent/extension-sdk package metadata", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(here, "..", "package.json"), "utf8")
  );

  it("is a dependency-free ESM package for Node >= 20", () => {
    assert.equal(packageJson.name, "@pragent/extension-sdk");
    assert.equal(packageJson.type, "module");
    assert.equal(packageJson.engines.node, ">=20");
    assert.equal(packageJson.private, undefined);
    assert.deepEqual(packageJson.dependencies ?? {}, {});
    assert.equal(packageJson.exports["."].types, "./src/index.d.ts");
    assert.equal(packageJson.exports["."].import, "./src/index.js");
  });

  it("exposes the fixed manifest and bundle filenames and shared limits", () => {
    assert.equal(PLUGIN_API_VERSION, 1);
    assert.equal(PLUGIN_MANIFEST_FILE, "plugin.json");
    assert.equal(PLUGIN_BUNDLE_FILE, "bundle.mjs");
    assert.equal(LIMITS.requestLineBytes, 64 * 1024);
    assert.equal(LIMITS.requestArgsBytes, 16 * 1024);
    assert.equal(LIMITS.requestInputs, 64);
    assert.equal(LIMITS.requestInputValueBytes, 16 * 1024);
    assert.equal(LIMITS.responseBytes, 1024 * 1024);
    assert.equal(LIMITS.resultMessageBytes, 64 * 1024);
    assert.equal(LIMITS.resultPromptBytes, 64 * 1024);
    assert.equal(LIMITS.timeoutMs, 30_000);
  });
});
