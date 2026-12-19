import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { applyConfigPatch, normalizeConfigOverrides, resolveConfig } from "../src/config.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const sdk = new URL("../src/index.js", import.meta.url).href;
const fixture = (name) => `import "${new URL(`fixtures/${name}-plugin.mjs`, import.meta.url).href}";`;

async function plugin(t, fields, source) {
  const dir = await mkdtemp(path.join(tmpdir(), "pragent-dev-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = { apiVersion: 1, id: "demo", name: "调试", version: "1", ...fields };
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "bundle.mjs"), source);
  return dir;
}

function run(dir, input, ...args) {
  const result = spawnSync(process.execPath, [cli, "dev", dir, ...args], {
    encoding: "utf8", windowsHide: true, input, timeout: 10_000
  });
  assert.ifError(result.error);
  const replies = result.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { ...result, replies };
}

describe("pragent-plugin dev", () => {
  it("一次性命令支持 --run 和结构化表单输入，插件日志不污染 stdout", async (t) => {
    const dir = await plugin(t, { commands: [{ id: "greet", title: "问候" }] }, fixture("commands"));
    const single = run(dir, "", "--run", "command greet 你好 世界");
    assert.equal(single.status, 0, single.stderr);
    assert.equal(single.replies[0].result.message, "hello 你好 世界");
    assert.match(single.stderr, /greet handled/);
    const form = { method: "command/run", params: { command: "greet", inputs: { name: "小王" } } };
    const batch = run(dir, `command greet A\n${JSON.stringify(form)}\n`);
    assert.equal(batch.status, 0, batch.stderr);
    assert.deepEqual(batch.replies.map(r => r.result.prompt), ["prompt:", "prompt:小王"]);
  });

  it("--cancel-after 在服务请求超时后发送 $/cancelRequest 并明确报告已取消", async (t) => {
    const source = `import { runService } from "${sdk}";
      await runService({
        commands: {
          fast: () => ({ message: "完成" }),
          wait: ({ signal, log }) => new Promise((resolve) => {
            log("wait:start");
            signal.addEventListener("abort", () => {
              log("wait:abort", signal.reason);
              resolve({ message: "迟到结果" });
            }, { once: true });
          })
        }
      });`;
    const dir = await plugin(t, {
      runtime: "service",
      commands: [{ id: "fast", title: "快" }, { id: "wait", title: "慢" }]
    }, source);
    const fast = run(dir, "", "--run", "command fast", "--cancel-after", "5000");
    assert.equal(fast.status, 0, fast.stderr);
    assert.deepEqual(fast.replies[0].result, { message: "完成" });

    const slow = run(dir, "", "--run", "command wait", "--cancel-after", "1000");
    assert.equal(slow.status, 1);
    assert.equal(slow.replies.length, 1);
    assert.deepEqual(slow.replies[0].error, { code: -32800, message: "请求已取消" });
    assert.match(slow.stderr, /wait:start/);
    assert.match(slow.stderr, /wait:abort cancelled/);
    assert.doesNotMatch(slow.stdout, /迟到结果/);

    const legacy = await plugin(t, { runtime: "service" }, `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const { id } = JSON.parse(line);
        if (id !== 2) continue;
        for (const n of [1, 2]) process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:n, result:n }) + '\\n');
      }`);
    const batch = run(legacy, "ui slow\nui next\n", "--cancel-after", "500");
    assert.equal(batch.replies[0].error.code, -32800);
    assert.deepEqual(batch.replies[1], { result: 2 });

    const commandDir = await plugin(t, { commands: [{ id: "greet", title: "问候" }] }, fixture("commands"));
    const rejected = run(commandDir, "", "--run", "command greet", "--cancel-after", "10");
    assert.equal(rejected.status, 1);
    assert.match(rejected.replies[0].error.message, /仅适用于服务插件/);
  });

  it("串行调试工具、钩子、事件和面板，反向调用可替换为指定结果", async (t) => {
    const dir = await plugin(t, {
      runtime: "service", agent: { beforeTurn: true },
      tools: [{ name: "echo", description: "回显", parameters: {} }]
    }, fixture("service"));
    const batch = run(dir, [
      'mock session/info {"name":"本地会话"}', 'tool echo {"value":2}',
      'hook beforeTurn {"includePlanSnapshot":true}', "event run/started", "ui events",
      "reload", "ui events", "exit"
    ].join("\n"));
    assert.equal(batch.status, 0, batch.stderr);
    const [tool, hook, event, before, after] = batch.replies;
    assert.deepEqual(JSON.parse(tool.result.content[0].text), {
      args: { value: 2 }, sessionId: "dev", info: { name: "本地会话" }
    });
    assert.equal(hook.result.reminder, "turn:dev:true");
    assert.deepEqual(event, { notified: true });
    assert.deepEqual(before.result, ["run/started"]);
    assert.deepEqual(after.result, []);
  });

  it("下次请求前重载新构建，旧服务先清理，同一插件的模拟设置保留", async (t) => {
    const bundle = (version) => `import { runService } from "${sdk}";
      let count;
      await runService({
        async activate({host}) { count = (await host.settings.get()).settings.count ?? 0; },
        deactivate({signal, log}) { log("清理", "${version}", signal.aborted); },
        async uiCall({host}) {
          await host.settings.set({count: ++count});
          return { version: "${version}", count };
        }
      });`;
    const dir = await plugin(t, { runtime: "service" }, bundle("1"));
    const child = spawn(process.execPath, [cli, "dev", dir], { windowsHide: true, timeout: 10_000 });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      child.stdin.write("ui count\n");
      assert.deepEqual(JSON.parse((await lines.next()).value).result, { version: "1", count: 1 });
      await writeFile(path.join(dir, "bundle.mjs"), bundle("2.0"));
      child.stdin.end("ui count\n");
      assert.deepEqual(JSON.parse((await lines.next()).value).result, { version: "2.0", count: 2 });
      assert.equal((await closed)[0], 0, stderr);
      assert.match(stderr, /清理 1 true[\s\S]*重载[\s\S]*清理 2\.0 true/);
    } finally {
      child.kill();
    }
  });

  it("不执行预检失败或没有声明命令的入口，报告脚本错误", async (t) => {
    const dir = await plugin(t, {}, 'console.error("入口已执行");');
    const batch = run(dir, "command missing\nui stats\n");
    assert.equal(batch.status, 1);
    assert.match(batch.replies[0].error.message, /未声明命令/);
    assert.match(batch.replies[1].error.message, /一次性插件/);
    assert.doesNotMatch(batch.stderr, /入口已执行/);
    await writeFile(path.join(dir, "plugin.json"), "{}");
    const invalid = run(dir, "command missing\n");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /plugin.json#apiVersion/);
    assert.doesNotMatch(invalid.stderr, /入口已执行/);
  });

  it("保留业务错误码，脚本继续处理下一行且非零退出", async (t) => {
    const dir = await plugin(t, { runtime: "service" }, fixture("service"));
    const batch = run(dir, "ui fail\nui events\n");
    assert.equal(batch.status, 1);
    assert.deepEqual(batch.replies[0].error, { code: -32000, message: "请先选择会话" });
    assert.deepEqual(batch.replies[1].result, []);
  });

  it("插件意外退出或污染 stdout 时不挂起", async (t) => {
    const dir = await plugin(t, { runtime: "service" }, 'console.log("错误的日志位置");');
    const invalid = run(dir, "ui test\n");
    assert.equal(invalid.status, 1);
    assert.match(invalid.replies[0].error.message, /stdout 协议错误/);
    await writeFile(path.join(dir, "bundle.mjs"), "process.exit(2);");
    const failed = run(dir, "ui test\n");
    assert.equal(failed.status, 1);
    assert.match(failed.replies[0].error.message, /插件进程退出：2/);
  });

  it("反向调用先检查权限，拒绝时返回 -32003 且不使用 mock", async (t) => {
    const source = `import { runService } from "${sdk}";
      async function attempt(run) {
        try { return { ok: await run() }; } catch (error) { return { code: error.code, method: error.method }; }
      }
      await runService({
        async uiCall({ host }) {
          return {
            get: await attempt(() => host.settings.get()),
            set: await attempt(() => host.settings.set({ saved: true })),
            loaded: await attempt(() => host.sessions.loaded())
          };
        }
      });`;
    const dir = await plugin(t, { runtime: "service", permissions: ["sessions/loaded"] }, source);
    const batch = run(dir, 'mock settings/get {"settings":{"injected":true}}\nui probe\n');
    assert.equal(batch.status, 0, batch.stderr);
    assert.deepEqual(batch.replies[0].result, {
      get: { code: -32003, method: "settings/get" },
      set: { code: -32003, method: "settings/set" },
      loaded: { ok: { sessions: [{ sessionId: "dev", isRunning: true }] } }
    });
    assert.match(batch.stderr, /拒绝 settings\/get/);
    assert.doesNotMatch(batch.stderr, /\[模拟宿主\] settings\/get/);

    const emptyDir = await plugin(t, { runtime: "service", permissions: [] }, source);
    const empty = run(emptyDir, "mock settings/get {\"settings\":{\"injected\":true}}\nui probe\n");
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(empty.replies[0].result, {
      get: { code: -32003, method: "settings/get" },
      set: { code: -32003, method: "settings/set" },
      loaded: { code: -32003, method: "sessions/loaded" }
    });
  });

  it("event/notify 未声明时不发送并报告失败", async (t) => {
    const source = `import { runService } from "${sdk}";
      const events = [];
      await runService({
        onEvent({ event }) { events.push(event); },
        uiCall() { return events; }
      });`;
    const restricted = await plugin(t, { runtime: "service", permissions: ["sessions/loaded"] }, source);
    const denied = run(restricted, "event run/started\nui events\n");
    assert.equal(denied.status, 1);
    assert.equal(denied.replies.length, 2);
    assert.equal(denied.replies[0].error.code, -32003);
    assert.match(denied.replies[0].error.message, /event\/notify/);
    assert.deepEqual(denied.replies[1].result, []);

    const allowed = await plugin(t, { runtime: "service", permissions: ["event/notify"] }, source);
    const delivered = run(allowed, "event run/started\nui events\n");
    assert.equal(delivered.status, 0, delivered.stderr);
    assert.deepEqual(delivered.replies[0], { notified: true });
    assert.deepEqual(delivered.replies[1].result, ["run/started"]);
  });

  it("按需比对 minHostVersion 并提示未指定目标", async (t) => {
    const source = `import { runService } from "${sdk}";
      await runService({ commands: { ping: () => ({ message: "pong" }) } });`;
    const fields = {
      runtime: "service",
      commands: [{ id: "ping", title: "Ping" }],
      minHostVersion: "9.9.9",
      minSdkVersion: "0.1.0"
    };
    const dir = await plugin(t, fields, source);
    const unchecked = run(dir, "", "--run", "command ping");
    assert.equal(unchecked.status, 0, unchecked.stderr);
    assert.equal(unchecked.replies[0].result.message, "pong");
    assert.match(unchecked.stderr, /未比对 minHostVersion/);

    const met = run(dir, "", "--run", "command ping", "--host-version", "9.9.9");
    assert.equal(met.status, 0, met.stderr);
    assert.doesNotMatch(met.stderr, /未比对/);

    const rejected = run(dir, "", "--run", "command ping", "--host-version", "1.0.8");
    assert.equal(rejected.status, 1);
    assert.equal(rejected.replies.length, 0);
    assert.match(rejected.stderr, /minHostVersion/);
    assert.match(rejected.stderr, /9\.9\.9/);

    const invalid = run(dir, "", "--run", "command ping", "--host-version", "1.0");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /X\.Y\.Z/);

    const staleSdk = await plugin(t, { ...fields, minSdkVersion: "9.0.0" }, source);
    const sdkFailure = run(staleSdk, "", "--run", "command ping");
    assert.equal(sdkFailure.status, 1);
    assert.match(sdkFailure.stderr, /minSdkVersion/);
  });

  it("配置解析映射旧键、回退非法值并只保留与默认值不同的覆盖项", () => {
    const configuration = [
      { key: "flag", title: "开关", type: "boolean", default: false, renamedFrom: "oldFlag" },
      { key: "mode", title: "模式", type: "enum", default: "a", options: ["a", "b"] },
      { key: "count", title: "数量", type: "number", default: 1, min: 0, max: 2 }
    ];
    assert.deepEqual(resolveConfig(configuration, {}), { flag: false, mode: "a", count: 1 });
    assert.deepEqual(resolveConfig(configuration, { oldFlag: true, mode: "b", count: 2 }), {
      flag: true, mode: "b", count: 2
    });
    assert.deepEqual(resolveConfig(configuration, { oldFlag: true, flag: false }), {
      flag: false, mode: "a", count: 1
    });
    assert.deepEqual(resolveConfig(configuration, { oldFlag: true, flag: "bad", mode: "c", count: 3, ghost: 1 }), {
      flag: false, mode: "a", count: 1
    });
    assert.deepEqual(normalizeConfigOverrides(configuration, { oldFlag: true, mode: "a", count: 3, ghost: 1 }), {
      flag: true
    });
    assert.deepEqual(applyConfigPatch(configuration, { oldFlag: true }, { flag: false, mode: "b" }), {
      mode: "b"
    });
    assert.deepEqual(applyConfigPatch(configuration, {}, { count: 0, flag: true }), {
      flag: true, count: 0
    });
    assert.throws(() => applyConfigPatch(configuration, {}, { ghost: true }), /未声明配置项/);
    assert.throws(() => applyConfigPatch(configuration, {}, { mode: "c" }), /不符合类型或范围约束/);
    assert.throws(() => applyConfigPatch(configuration, {}, { count: 2.1 }), /不符合类型或范围约束/);
    assert.throws(() => applyConfigPatch(configuration, {}, []), /配置补丁/);
  });

  it("config 指令返回完整值表、校验补丁且不启动服务", async (t) => {
    const dir = await plugin(t, {
      runtime: "service",
      permissions: ["settings/get"],
      configuration: [
        { key: "flag", title: "开关", type: "boolean", default: false },
        { key: "rate", title: "比例", type: "number", default: 0.5, min: 0, max: 1.5 },
        { key: "mode", title: "模式", type: "enum", default: "a", options: ["a", "b"] },
        { key: "name", title: "名称", type: "string", default: "默认", minLength: 1, maxLength: 4 }
      ]
    }, 'console.error("ENTRY RAN");');
    const batch = run(dir, [
      "config get",
      'config set {"flag":true,"rate":1.5,"mode":"b","name":"会话"}',
      "config get",
      'config set {"flag":false}',
      "config reset",
      "config get"
    ].join("\n"));
    assert.equal(batch.status, 0, batch.stderr);
    assert.doesNotMatch(batch.stderr, /ENTRY RAN/);
    assert.deepEqual(batch.replies.map((reply) => reply.result), [
      { flag: false, rate: 0.5, mode: "a", name: "默认" },
      { flag: true, rate: 1.5, mode: "b", name: "会话" },
      { flag: true, rate: 1.5, mode: "b", name: "会话" },
      { flag: false, rate: 1.5, mode: "b", name: "会话" },
      { flag: false, rate: 0.5, mode: "a", name: "默认" },
      { flag: false, rate: 0.5, mode: "a", name: "默认" }
    ]);

    const invalid = run(dir, [
      'config set {"missing":true}',
      'config set {"flag":1}',
      'config set {"rate":-0.1}',
      'config set {"rate":1.51}',
      'config set {"mode":"c"}',
      'config set {"name":"超过四个字符"}',
      'config set null'
    ].join("\n"));
    assert.equal(invalid.status, 1);
    assert.equal(invalid.replies.length, 7);
    for (const reply of invalid.replies) {
      assert.equal(reply.error.code, -32602);
      assert.ok(reply.error.message);
    }
    assert.doesNotMatch(invalid.stderr, /ENTRY RAN/);
  });

  it("未声明 configuration 时拒绝宿主与 CLI 的配置 get/set/reset", async (t) => {
    const source = `import { runService } from "${sdk}";
      await runService({ ui: { async call({ host }) {
        try { return { ok: await host.config.get() }; }
        catch (error) { return { code: error.code, message: error.message }; }
      } } });`;
    const dir = await plugin(t, { runtime: "service" }, source);
    const batch = run(dir, "ui probe\nconfig get\nconfig set {}\nconfig reset\n");
    assert.equal(batch.status, 1);
    assert.equal(batch.replies.length, 4);
    assert.equal(batch.replies[0].result.code, -32603);
    assert.match(batch.replies[0].result.message, /未声明 configuration/);
    for (const reply of batch.replies.slice(1)) {
      assert.equal(reply.error.code, -32602);
      assert.match(reply.error.message, /未声明 configuration/);
    }
  });

  it("宿主配置 RPC 独立于 mock 与私有 settings，仅实际变更时通知运行中的插件", async (t) => {
    const source = `import { runService } from "${sdk}";
      const events = [];
      const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
      await runService({
        events: { onEvent({ event, payload }) { if (event === "config/changed") events.push(payload.config); } },
        async uiCall({ host, method, params }) {
          if (method === "read") {
            await wait();
            return { settings: await host.settings.get(), config: await host.config.get(), events };
          }
          if (method === "update") {
            try { return { config: await host.config.update(params) }; }
            catch (error) { return { code: error.code, message: error.message }; }
          }
          if (method === "reset") {
            try { return { config: await host.config.reset() }; }
            catch (error) { return { code: error.code, message: error.message }; }
          }
          return { method, params };
        }
      });`;
    const dir = await plugin(t, {
      runtime: "service",
      permissions: ["settings/get", "settings/set", "event/notify"],
      configuration: [{ key: "flag", title: "开关", type: "boolean", default: false }]
    }, source);
    const batch = run(dir, [
      'mock settings/get {"settings":{"mocked":true}}',
      'mock settings/set {"settings":{"mockedSet":true}}',
      "ui read",
      'ui update {"flag":true}',
      'ui update {"flag":true}',
      "ui read",
      'config set {"flag":false}',
      "config reset",
      'config set {"flag":true}',
      "config reset",
      'config set {"flag":true}',
      "ui reset",
      'ui update {"flag":"bad"}',
      "ui read"
    ].join("\n"));
    assert.equal(batch.status, 0, batch.stderr);
    const r = batch.replies;
    assert.deepEqual(r[0].result, { settings: { settings: { mocked: true } }, config: { flag: false }, events: [] });
    assert.deepEqual(r[1].result, { config: { flag: true } });
    assert.deepEqual(r[2].result, { config: { flag: true } });
    assert.deepEqual(r[3].result, {
      settings: { settings: { mocked: true } }, config: { flag: true }, events: [{ flag: true }]
    });
    assert.deepEqual(r[4].result, { flag: false });
    assert.deepEqual(r[5].result, { flag: false });
    assert.deepEqual(r[6].result, { flag: true });
    assert.deepEqual(r[7].result, { flag: false });
    assert.deepEqual(r[8].result, { flag: true });
    assert.deepEqual(r[9].result, { config: { flag: false } });
    assert.equal(r[10].result.code, -32603);
    assert.match(r[10].result.message, /不符合类型或范围约束/);
    assert.deepEqual(r[11].result, {
      settings: { settings: { mocked: true } },
      config: { flag: false },
      events: [{ flag: true }, { flag: false }, { flag: true }, { flag: false }, { flag: true }, { flag: false }]
    });
  });

  it("配置写入需要 settings/set，变更通知需要 event/notify", async (t) => {
    const source = `import { runService } from "${sdk}";
      const events = [];
      await runService({
        events: { onEvent({ event }) { events.push(event); } },
        async uiCall({ host, method }) {
          if (method === "events") { await new Promise((resolve) => setTimeout(resolve, 30)); return events; }
          if (method === "read") return await host.config.get();
          if (method === "set") {
            try { return { ok: await host.config.update({ flag: true }) }; }
            catch (error) { return { code: error.code, method: error.method }; }
          }
          return null;
        }
      });`;
    const base = {
      runtime: "service",
      configuration: [{ key: "flag", title: "开关", type: "boolean", default: false }]
    };
    const restricted = await plugin(t, { ...base, permissions: ["settings/get"] }, source);
    const denied = run(restricted, "ui set\nui read\n");
    assert.equal(denied.status, 0, denied.stderr);
    assert.deepEqual(denied.replies[0].result, { code: -32003, method: "settings/set" });
    assert.deepEqual(denied.replies[1].result, { flag: false });

    const noEvents = await plugin(t, { ...base, permissions: ["settings/get", "settings/set"] }, source);
    const quiet = run(noEvents, 'ui set\nconfig set {"flag":false}\nconfig reset\nui events\n');
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.deepEqual(quiet.replies[0].result, { ok: { flag: true } });
    assert.deepEqual(quiet.replies[3].result, []);

    const legacy = await plugin(t, { ...base }, source);
    const allowed = run(legacy, 'ui set\nui events\n');
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.deepEqual(allowed.replies[0].result, { ok: { flag: true } });
    assert.deepEqual(allowed.replies[1].result, ["config/changed"]);
  });

  it("command/run 声明配置时注入当前值表，command 插件同样可用", async (t) => {
    const service = await plugin(t, {
      runtime: "service",
      permissions: ["settings/get"],
      commands: [{ id: "show", title: "显示" }],
      configuration: [{ key: "flag", title: "开关", type: "boolean", default: false }]
    }, `import { runService } from "${sdk}";
      await runService({ commands: { show: ({ config }) => ({ data: { config: { ...config }, frozen: Object.isFrozen(config) } }) } });`);
    const serviceBatch = run(service, 'command show\nconfig set {"flag":true}\ncommand show\n');
    assert.equal(serviceBatch.status, 0, serviceBatch.stderr);
    assert.deepEqual(serviceBatch.replies[0].result.data, { config: { flag: false }, frozen: true });
    assert.deepEqual(serviceBatch.replies[1].result, { flag: true });
    assert.deepEqual(serviceBatch.replies[2].result.data, { config: { flag: true }, frozen: true });

    const command = await plugin(t, {
      commands: [{ id: "show", title: "显示" }],
      permissions: [],
      configuration: [{ key: "flag", title: "开关", type: "boolean", default: false }]
    }, `import { runExtension } from "${sdk}";
      await runExtension(({ config }) => ({ data: { config: { ...config }, frozen: Object.isFrozen(config) } }));`);
    const commandBatch = run(command, 'config set {"flag":true}\ncommand show\n');
    assert.equal(commandBatch.status, 0, commandBatch.stderr);
    assert.deepEqual(commandBatch.replies[0].result, { flag: true });
    assert.deepEqual(commandBatch.replies[1].result.data, { config: { flag: true }, frozen: true });
  });

  it("同 id 重载保留覆盖值，按当前 key 或 renamedFrom 旧 key 映射", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "pragent-dev-config-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = `import { runService } from "${sdk}";
      await runService({ ui: { async call({ host }) { return { config: await host.config.get() }; } } });`;
    const write = async (configuration) => {
      await writeFile(path.join(dir, "plugin.json"), JSON.stringify({
        apiVersion: 1, id: "demo", name: "调试", version: "1",
        runtime: "service", permissions: ["settings/get"], configuration
      }));
    };
    await write([{ key: "oldFlag", title: "旧开关", type: "boolean", default: false }]);
    await writeFile(path.join(dir, "bundle.mjs"), source);
    const child = spawn(process.execPath, [cli, "dev", dir], { windowsHide: true, timeout: 10_000 });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const request = async (line) => {
      child.stdin.write(`${line}\n`);
      const { done, value } = await lines.next();
      assert.ok(!done, stderr);
      return JSON.parse(value);
    };
    try {
      assert.deepEqual((await request('config set {"oldFlag":true}')).result, { oldFlag: true });
      assert.deepEqual((await request("ui read")).result, { config: { oldFlag: true } });
      await write([
        { key: "newFlag", title: "新开关（更长以触发重载）", type: "boolean", default: false, renamedFrom: "oldFlag" }
      ]);
      assert.deepEqual((await request("ui read")).result, { config: { newFlag: true } });
      assert.deepEqual((await request('config set {"newFlag":false}')).result, { newFlag: false });
      await write([{ key: "newFlag", title: "新开关（默认值改为 true）", type: "boolean", default: true }]);
      assert.deepEqual((await request("config get")).result, { newFlag: true });
      child.stdin.end();
      const [code] = await closed;
      assert.equal(code, 0, stderr);
    } finally {
      child.kill();
    }
  });
});
