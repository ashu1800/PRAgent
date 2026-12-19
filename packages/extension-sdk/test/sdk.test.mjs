import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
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

  it("只公开插件明确标记的业务错误", async () => {
    const result = await run({ command: "publicError", args: "", inputs: {} });
    assert.deepEqual(parseSingleResponse(result).error, { code: -32602, message: "需要名字" });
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

  it("提供只读冻结的 ctx.config，未提供时为空对象并拒绝非法键值", async () => {
    const omitted = await run({ command: "config", args: "", inputs: {} });
    assert.deepEqual(parseSingleResponse(omitted).result.data, {
      config: {}, frozen: true, plain: true
    });
    const provided = await run({
      command: "config", args: "", inputs: {},
      config: { flag: true, count: 2.5, name: "中文" }
    });
    assert.deepEqual(parseSingleResponse(provided).result.data, {
      config: { flag: true, count: 2.5, name: "中文" }, frozen: true, plain: true
    });
    for (const config of [null, [], "x", { flag: { nested: true } }, { flag: null }, { Bad: true }, { constructor: 1 }]) {
      const result = await runRaw(`${JSON.stringify(request({ command: "config", args: "", inputs: {}, config }))}\n`);
      assert.equal(result.code, 1, JSON.stringify(config));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /params\.config/);
    }
  });
});

function spawnFixture(fixture, ...args) {
  const child = spawn(process.execPath, [fixture, ...args], { windowsHide: true, timeout: 10_000 });
  child.stdin.on("error", () => {});
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, "close");
  return {
    child,
    send: message => child.stdin.write(JSON.stringify(message) + "\n"),
    async nextMessage() {
      const { done, value } = await lines.next();
      assert.ok(!done, "服务未返回消息：" + stderr);
      return JSON.parse(value);
    },
    async waitForStderr(pattern) {
      const matches = () => typeof pattern === "string" ? stderr.includes(pattern) : pattern.test(stderr);
      if (matches()) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`等待 stderr 输出超时：${pattern}\n${stderr}`));
        }, 5_000);
        const onData = () => {
          if (!matches()) return;
          cleanup();
          resolve();
        };
        const cleanup = () => {
          clearTimeout(timer);
          child.stderr.off("data", onData);
        };
        child.stderr.on("data", onData);
      });
    },
    async waitForExit() {
      const [code, signal] = await closed;
      return { code, signal, stdout, stderr };
    }
  };
}

describe("@pragent/extension-sdk service mode", () => {
  const fixture = path.join(here, "fixtures", "service-plugin.mjs");
  const spawnService = (...args) => spawnFixture(fixture, ...args);
  const configFixture = path.join(here, "fixtures", "config-plugin.mjs");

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

  it("两种模式共用命名空间、只读输入和处理器查找规则", async () => {
    const service = spawnService();
    try {
      const inputs = { ["__proto__"]: "合法值" };
      service.send(request({ command: "/plugin:demo:inputs", args: "", inputs }));
      assert.deepEqual((await service.nextMessage()).result.data, {
        commandId: "inputs", inputs, frozen: true, plain: true
      });
      for (const [method, params] of [
        ["command/run", { command: "constructor" }],
        ["command/run", { command: "ping", inputs: { key: 1 } }],
        ["tool/call", { tool: "constructor", arguments: {} }],
        ["tool/call", { tool: "echo", arguments: [] }]
      ]) {
        service.send(request(params, { method }));
        assert.equal((await service.nextMessage()).error.code, -32602);
      }
    } finally {
      service.child.stdin.end();
    }
  });

  it("事件只接受 event/notify，异常和超大结果不会阻塞后续调用", async () => {
    const service = spawnService();
    try {
      for (const method of ["other", "event/notify"]) {
        service.send({ jsonrpc: "2.0", method, params: { event: "done" } });
      }
      service.send(request({ command: "boom" }));
      assert.deepEqual((await service.nextMessage()).error, { code: -32603, message: "插件执行失败" });
      service.send(request({ command: "large" }));
      assert.match((await service.nextMessage()).error.message, /16 MiB/);
      service.send(request({ method: "fail" }, { method: "ui/call" }));
      assert.deepEqual((await service.nextMessage()).error, { code: -32000, message: "请先选择会话" });
      service.send(request({ method: "events" }, { method: "ui/call" }));
      assert.deepEqual((await service.nextMessage()).result, ["done"]);
    } finally {
      service.child.stdin.end();
    }
  });

  it("同号的双向请求独立配对，乱序响应和宿主错误可区分", async () => {
    const service = spawnService();
    try {
      const settings = (id) => request({ method: "settings" }, { method: "ui/call", id });
      service.send(settings(1));
      service.send(settings(2));
      const first = await service.nextMessage();
      const second = await service.nextMessage();
      assert.equal(first.method, "settings/get");
      assert.notEqual(first.id, second.id);
      service.send({ jsonrpc: "2.0", id: second.id, error: { code: -32003, message: "拒绝" } });
      assert.deepEqual(await service.nextMessage(), {
        jsonrpc: "2.0", id: 2, result: { method: "settings/get", code: -32003 }
      });
      service.send({ jsonrpc: "2.0", id: first.id, result: { settings: { ok: true } } });
      assert.deepEqual(await service.nextMessage(), {
        jsonrpc: "2.0", id: 1, result: { settings: { ok: true } }
      });
    } finally {
      service.child.stdin.end();
    }
  });

  it("反向调用超时后忽略迟到的结果，关闭输入会拒绝未完成的调用", async () => {
    const service = spawnService("150");
    try {
      service.send(request({ method: "settings" }, { method: "ui/call" }));
      const late = await service.nextMessage();
      assert.equal((await service.nextMessage()).result.code, "TIMEOUT");
      service.send({ jsonrpc: "2.0", id: late.id, result: {} });
      service.send(request({ method: "settings" }, { method: "ui/call", id: 2 }));
      assert.equal((await service.nextMessage()).method, "settings/get");
      service.child.stdin.end();
      assert.equal((await service.nextMessage()).result.code, "CLOSED");
    } finally {
      service.child.stdin.end();
    }
  });

  it("服务按 UTF-8 字节限制无换行输入，拒绝超限行", async () => {
    const output = await runRaw(Buffer.alloc(LIMITS.serviceLineBytes + 1, 32), fixture);
    assert.equal(output.code, 1);
    assert.match(output.stderr, /16 MiB/);
    assert.equal(output.stdout, "");
  });

  it("未知服务方法返回 -32602", async () => {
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

  it("host.config 发送 scope: config 的 RPC 并解包值表，旧宿主缺字段时明确报错", async () => {
    const service = spawnFixture(configFixture);
    try {
      service.send({ jsonrpc: "2.0", id: 1, method: "ui/call", params: { method: "get", params: {} } });
      const get = await service.nextMessage();
      assert.equal(get.method, "settings/get");
      assert.deepEqual(get.params, { scope: "config" });
      service.send({ jsonrpc: "2.0", id: get.id, result: { config: { flag: false } } });
      assert.deepEqual((await service.nextMessage()).result, { ok: { flag: false } });

      service.send({ jsonrpc: "2.0", id: 2, method: "ui/call", params: { method: "update", params: { flag: true } } });
      const update = await service.nextMessage();
      assert.equal(update.method, "settings/set");
      assert.deepEqual(update.params, { scope: "config", patch: { flag: true } });
      service.send({ jsonrpc: "2.0", id: update.id, result: { config: { flag: true } } });
      assert.deepEqual((await service.nextMessage()).result, { ok: { flag: true } });

      service.send({ jsonrpc: "2.0", id: 3, method: "ui/call", params: { method: "reset", params: {} } });
      const reset = await service.nextMessage();
      assert.equal(reset.method, "settings/set");
      assert.deepEqual(reset.params, { scope: "config", reset: true });
      service.send({ jsonrpc: "2.0", id: reset.id, result: { config: { flag: false } } });
      assert.deepEqual((await service.nextMessage()).result, { ok: { flag: false } });

      // 旧宿主只返回 settings 字段：不能把它误当作配置值表。
      for (const [id, method, params, hostMethod, hostResult] of [
        [4, "get", {}, "settings/get", { settings: { old: true } }],
        [5, "update", { flag: true }, "settings/set", { settings: { old: true } }],
        [6, "reset", {}, "settings/set", { settings: { old: true } }]
      ]) {
        service.send({ jsonrpc: "2.0", id, method: "ui/call", params: { method, params } });
        const hostCall = await service.nextMessage();
        assert.equal(hostCall.method, hostMethod);
        service.send({ jsonrpc: "2.0", id: hostCall.id, result: hostResult });
        const reply = await service.nextMessage();
        assert.equal(reply.id, id);
        assert.equal(reply.result.error.name, "HostCallError");
        assert.equal(reply.result.error.code, "INVALID_RESPONSE");
        assert.equal(reply.result.error.method, hostMethod);
        assert.match(reply.result.error.message, /宿主不支持插件配置/);
      }
    } finally {
      service.child.stdin.end();
      service.child.kill();
    }
  });

  it("服务命令同样获得只读冻结的 ctx.config", async () => {
    const service = spawnFixture(configFixture);
    try {
      service.send({ jsonrpc: "2.0", id: 1, method: "command/run", params: { command: "config", args: "", inputs: {} } });
      assert.deepEqual((await service.nextMessage()).result.data, { config: {}, frozen: true, plain: true });
      service.send({
        jsonrpc: "2.0", id: 2, method: "command/run",
        params: { command: "config", args: "", inputs: {}, config: { flag: true, count: 3 } }
      });
      assert.deepEqual((await service.nextMessage()).result.data, {
        config: { flag: true, count: 3 }, frozen: true, plain: true
      });
    } finally {
      service.child.stdin.end();
      service.child.kill();
    }
  });
});

describe("@pragent/extension-sdk service lifecycle", () => {
  const spawnLifecycle = mode => spawnFixture(path.join(here, "fixtures", "lifecycle.mjs"), mode);

  it("激活可反向调用宿主，期间请求等待激活后分派", async () => {
    const service = spawnLifecycle("activate-host");
    try {
      service.send(request({ command: "status", args: "", inputs: {} }));
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.method, "settings/get");
      assert.deepEqual(hostCall.params, {});
      service.send({ jsonrpc: "2.0", id: hostCall.id, result: { settings: { ready: true } } });
      const response = await service.nextMessage();
      assert.equal(response.id, 1);
      assert.deepEqual(response.result.data, {
        activationCount: 1, deactivationCount: 0, aborted: false
      });
      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /activate 1 true false/);
      assert.match(exit.stderr, /activate:host \{"settings":\{"ready":true\}\}/);
      assert.match(exit.stderr, /activate:done 1 false/);
      assert.match(exit.stderr, /deactivate 1 true/);
    } finally {
      service.child.kill();
    }
  });

  it("EOF 中止信号、拒绝在途宿主调用，并等待异步 deactivate 清理", async () => {
    const service = spawnLifecycle("deactivate-async");
    try {
      service.send(request({ command: "pendingHost", args: "", inputs: {} }));
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.method, "settings/get");
      service.child.stdin.end();
      const response = await service.nextMessage();
      assert.equal(response.id, 1);
      assert.deepEqual(response.result.data, {
        closed: true, code: "CLOSED", method: "settings/get", aborted: true
      });
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /deactivate 1 true/);
      assert.match(exit.stderr, /deactivate:async-done/);
    } finally {
      service.child.kill();
    }
  });

  it("清理不等待仍在运行的处理器，仍会中止信号并执行 deactivate", async () => {
    const service = spawnLifecycle("deactivate-async");
    try {
      service.send(request({ command: "stuck", args: "", inputs: {} }, { id: 1 }));
      service.send(request({ command: "status", args: "", inputs: {} }, { id: 2 }));
      const status = await service.nextMessage();
      assert.equal(status.id, 2);
      assert.equal(status.result.data.activationCount, 1);
      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /handler:aborted/);
      assert.match(exit.stderr, /deactivate 1 true/);
      assert.match(exit.stderr, /deactivate:async-done/);
      assert.doesNotMatch(exit.stdout, /"id":1/);
    } finally {
      service.child.kill();
    }
  });

  it("activate 失败时无需关闭 stdin 也会退出且不调用 deactivate", async () => {
    const service = spawnLifecycle("activate-fail");
    try {
      const exit = await service.waitForExit();
      assert.equal(exit.code, 1, exit.stderr);
      assert.equal(exit.stdout, "");
      assert.match(exit.stderr, /服务激活失败/);
      assert.doesNotMatch(exit.stderr, /secret-activation-detail/);
      assert.doesNotMatch(exit.stderr, /deactivate 1/);
    } finally {
      service.child.kill();
    }
  });

  it("activate 未完成时 EOF 会中止并拒绝其宿主调用，不并发调用 deactivate", async () => {
    const service = spawnLifecycle("activate-host");
    try {
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.method, "settings/get");
      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /activate 1 true false/);
      assert.doesNotMatch(exit.stderr, /activate:done/);
      assert.doesNotMatch(exit.stderr, /deactivate 1/);
      assert.equal(exit.stdout, `${JSON.stringify(hostCall)}\n`);
    } finally {
      service.child.kill();
    }
  });

  it("拒绝非函数的 activate 或 deactivate 配置", async () => {
    for (const [mode, name] of [
      ["invalid-activate", "activate"],
      ["invalid-deactivate", "deactivate"]
    ]) {
      const service = spawnLifecycle(mode);
      try {
        const exit = await service.waitForExit();
        assert.equal(exit.code, 1, exit.stderr);
        assert.equal(exit.stdout, "");
        assert.match(exit.stderr, new RegExp(`handlers\\.${name} 必须是函数`));
        assert.doesNotMatch(exit.stderr, /activate 1/);
      } finally {
        service.child.kill();
      }
    }
  });

  it("deactivate 抛错时记录停用失败并设置非零退出码", async () => {
    const service = spawnLifecycle("deactivate-fail");
    try {
      service.send(request({ command: "status", args: "", inputs: {} }));
      const status = await service.nextMessage();
      assert.equal(status.id, 1);
      assert.equal(status.result.data.aborted, false);
      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 1, exit.stderr);
      assert.match(exit.stderr, /deactivate 1 true/);
      assert.match(exit.stderr, /服务停用失败/);
      assert.doesNotMatch(exit.stderr, /secret-deactivation-detail/);
    } finally {
      service.child.kill();
    }
  });
});

describe("@pragent/extension-sdk request cancellation", () => {
  const spawnCancel = (mode) => spawnFixture(path.join(here, "fixtures", "cancel-plugin.mjs"), ...(mode ? [mode] : []));

  it("命令、工具、钩子和面板请求各有独立信号，取消只中止匹配请求且不回传迟到响应", async () => {
    const service = spawnCancel();
    try {
      service.send(request({ command: "wait", args: "c", inputs: {} }, { id: 11 }));
      service.send({ jsonrpc: "2.0", id: 12, method: "tool/call", params: { tool: "wait", arguments: {} } });
      service.send({ jsonrpc: "2.0", id: 13, method: "hook/beforeTurn", params: {} });
      service.send({ jsonrpc: "2.0", id: 14, method: "ui/call", params: { method: "slow", params: {} } });
      for (const pattern of [
        "command:c:start true false false",
        "tool:wait:start true false false",
        "hook:beforeTurn:start true false false",
        "ui:slow:start true false false"
      ]) {
        await service.waitForStderr(pattern);
      }

      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 11, reason: "cancelled" } });
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 12, reason: "timeout" } });
      await service.waitForStderr("command:c:abort true cancelled");
      await service.waitForStderr("tool:wait:abort true timeout");

      // 未被取消的请求仍在等待，新请求正常完成，服务级 signal 未中止。
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 20 }));
      const status = await service.nextMessage();
      assert.equal(status.id, 20);
      assert.deepEqual(status.result.data, {
        hasSignal: true, same: false, aborted: false, serviceAborted: false
      });

      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 13, reason: "cancelled" } });
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 14, reason: "timeout" } });
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 21 }));
      assert.equal((await service.nextMessage()).id, 21);
      await service.waitForStderr("hook:beforeTurn:abort true cancelled");
      await service.waitForStderr("ui:slow:abort true timeout");

      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /deactivate true/);
      assert.doesNotMatch(exit.stdout, /"id":(11|12|13|14)/);
    } finally {
      service.child.kill();
    }
  });

  it("激活排队期间收到取消同样生效，不启动处理器也不回传响应", async () => {
    const service = spawnCancel("delay-activate");
    try {
      service.send(request({ command: "queued", args: "", inputs: {} }, { id: 1 }));
      await service.waitForStderr("activate:start false");
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 1, reason: "cancelled" } });
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 2 }));
      const response = await service.nextMessage();
      assert.equal(response.id, 2);
      assert.equal(response.result.data.serviceAborted, false);
      await service.waitForStderr("activate:done false");
      service.child.stdin.end();
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.doesNotMatch(exit.stderr, /queued:start/);
      assert.equal(exit.stdout, `${JSON.stringify(response)}\n`);
    } finally {
      service.child.kill();
    }
  });

  it("取消不影响同号反向宿主调用，忽略未知、已完成与非法通知", async () => {
    const service = spawnCancel();
    try {
      service.send(request({ command: "roundtrip", args: "", inputs: {} }, { id: 1 }));
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.id, 1);
      assert.equal(hostCall.method, "settings/get");
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 1, reason: "cancelled" } });
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 999, reason: "timeout" } });
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: "bad" });
      service.send({ jsonrpc: "2.0", id: 1, result: { settings: { ok: true } } });
      await service.waitForStderr(/roundtrip:host .* true cancelled/);
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 2 }));
      assert.equal((await service.nextMessage()).id, 2);

      // 已完成请求的取消被忽略；非法 reason 或 params 不会中止等待中的请求。
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 2, reason: "cancelled" } });
      service.send(request({ command: "wait", args: "keep", inputs: {} }, { id: 3 }));
      await service.waitForStderr("command:keep:start true false false");
      for (const params of [{ id: 3, reason: "bogus" }, { id: 3 }, null]) {
        service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params });
      }
      service.send({ jsonrpc: "2.0", method: "event/notify", params: { event: "done" } });
      await service.waitForStderr("event done true false");
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 4 }));
      assert.equal((await service.nextMessage()).id, 4);
      service.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 3, reason: "timeout" } });
      await service.waitForStderr("command:keep:abort true timeout");
      service.send(request({ command: "signal", args: "", inputs: {} }, { id: 5 }));
      assert.equal((await service.nextMessage()).id, 5);
    } finally {
      service.child.stdin.end();
      service.child.kill();
    }
  });

  it("EOF 仍中止全部请求的独立信号，保留 CLOSED 回应与停用语义", async () => {
    const service = spawnCancel();
    try {
      service.send(request({ command: "pendingHost", args: "", inputs: {} }, { id: 1 }));
      const hostCall = await service.nextMessage();
      assert.equal(hostCall.method, "settings/get");
      service.send(request({ command: "stuck", args: "", inputs: {} }, { id: 2 }));
      await service.waitForStderr("stuck:start false false");
      service.child.stdin.end();
      const reply = await service.nextMessage();
      assert.equal(reply.id, 1);
      assert.deepEqual(reply.result.data, {
        closed: true, code: "CLOSED", signalAborted: true, serviceAborted: true
      });
      const exit = await service.waitForExit();
      assert.equal(exit.code, 0, exit.stderr);
      assert.match(exit.stderr, /stuck:abort true/);
      assert.match(exit.stderr, /deactivate true/);
      assert.doesNotMatch(exit.stdout, /"id":2/);
    } finally {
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
