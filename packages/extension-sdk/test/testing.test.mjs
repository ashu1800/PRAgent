import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PluginError } from "@pragent/extension-sdk";
import { createPluginTest } from "@pragent/extension-sdk/testing";

const sdk = new URL("../src/index.js", import.meta.url).href;
const fixture = name => `import "${new URL(`fixtures/${name}.mjs`, import.meta.url).href}";`;
const commands = (...names) => names.map(id => ({ id, title: id }));
const configuration = [{ key: "count", type: "number", title: "数量", default: 1, min: 0 }];

async function build(t, fields, source) {
  const dir = await mkdtemp(path.join(tmpdir(), "pragent-plugin-test-"));
  const manifest = { apiVersion: 1, id: "demo", name: "测试", version: "1.0.0", ...fields };
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "bundle.mjs"), source);
  if (fields.panels) await writeFile(path.join(dir, "ui.html"), "<p>测试</p>");
  const instances = [];
  t.after(async () => {
    await Promise.all(instances.map(plugin => plugin.close()));
    await rm(dir, { recursive: true, force: true });
  });
  return async options => {
    const plugin = await createPluginTest(dir, options);
    instances.push(plugin);
    return plugin;
  };
}

describe("@pragent/extension-sdk/testing", () => {
  it("预检版本和贡献声明，拒绝调用时不启动入口", async t => {
    const open = await build(t, { minHostVersion: "1.0.8", runtime: "service", permissions: [] }, 'console.error("入口已启动")');
    await assert.rejects(open({ hostVersion: "1.0.7" }), /plugin.json#minHostVersion/);
    const plugin = await open({ hostVersion: "1.0.8" });
    await assert.rejects(plugin.command("missing"), /未声明命令/);
    await assert.rejects(plugin.tool("missing"), /未声明工具/);
    await assert.rejects(plugin.hook("beforeTurn"), /未启用钩子/);
    await assert.rejects(plugin.event("run/started"), { code: -32003 });
    assert.throws(() => plugin.panel("missing"), /未声明富面板/);
    assert.equal(plugin.stderr, "");
  });

  it("一次性 command 与服务 run 兼容既有命令分派写法", async t => {
    const one = await build(t, { commands: commands("a") }, `import { runExtension } from "${sdk}";
      await runExtension({ command: ({ commandId }) => ({ message: commandId }) });`);
    const service = await build(t, { runtime: "service", commands: commands("a") }, `import { runService } from "${sdk}";
      await runService({ run: ({ sessionId }) => ({ message: sessionId }) });`);
    assert.deepEqual(await (await one()).command("a"), { message: "a" });
    assert.deepEqual(await (await service()).command("a"), { message: "test" });
  });

  it("一次性命令传递输入和配置，保留业务错误码和日志", async t => {
    const open = await build(t, { commands: commands("greet", "config", "boom"), configuration }, fixture("commands-plugin"));
    const plugin = await open({ config: { count: 2 } });
    const greeting = await plugin.command("greet", { args: "朋友", inputs: { name: "小明" } });
    assert.equal(greeting.message, "hello 朋友");
    assert.equal(greeting.prompt, "prompt:小明");
    assert.match(plugin.stderr, /greet handled/);
    assert.deepEqual((await plugin.command("config")).data.config, { count: 2 });
    await assert.rejects(plugin.command("boom"), { code: -32603, message: "插件执行失败" });
    await assert.rejects(plugin.ui("stats"), /一次性插件/);
  });

  it("服务复用会话、处理工具和三种钩子；调用按提交顺序执行，错误不阻塞后续请求", async t => {
    const open = await build(t, {
      runtime: "service", agent: { beforeTurn: true, requestContext: true, afterStep: true },
      tools: [{ name: "echo", description: "回显", parameters: {} }], permissions: ["session/info", "event/notify"]
    }, fixture("service-plugin"));
    const plugin = await open({ sessionId: "s1" });
    plugin.mock("session/info", { name: "测试会话" });
    const [tool, turn, context, step] = await Promise.all([
      plugin.tool("echo", { n: 1 }), plugin.hook("beforeTurn", { includePlanSnapshot: true }),
      plugin.hook("requestContext", { runId: "r", isSubagent: true }),
      plugin.hook("afterStep", { toolCalls: [{ id: "1", name: "bash" }] })
    ]);
    assert.deepEqual(JSON.parse(tool.content[0].text), { args: { n: 1 }, sessionId: "s1", info: { name: "测试会话" } });
    assert.equal(turn.reminder, "turn:s1:true");
    assert.deepEqual(context, { systemPrompt: "ctx:true", reminder: "ctxrem:r" });
    assert.equal(step.blockTools.message, "blocked:bash");
    await plugin.event("run/started", {});
    await assert.rejects(plugin.ui("fail"), err => err instanceof PluginError && err.code === -32000);
    assert.deepEqual(await plugin.ui("events"), ["run/started"]);
    plugin.mock("settings/get", { settings: { count: 9 } });
    assert.deepEqual(await plugin.ui("settings"), { method: "settings/get", code: -32003 });
    assert.equal(plugin.calls.at(-1).error.code, -32003);
  });

  it("实例隔离私有设置与配置，模拟用户补丁按清单校验并触发变更通知", async t => {
    const open = await build(t, {
      runtime: "service", configuration, permissions: ["settings/get", "settings/set", "event/notify"]
    }, `import { runService } from "${sdk}";
      const events = [];
      await runService({
        onEvent({ event, payload }) { events.push([event, payload.config]); },
        async uiCall({ host, method, params }) {
          if (method === "write") return host.settings.set(params);
          return { events, config: await host.config.get(), ...(await host.settings.get()) };
        }
      });`);
    const first = await open({ settings: { saved: 1 } });
    const second = await open();
    assert.deepEqual((await first.ui("read")).settings, { saved: 1 });
    await first.ui("write", { saved: 2 });
    assert.deepEqual(first.settings, { saved: 2 });
    assert.deepEqual(first.config.update({ count: 3 }), { count: 3 });
    first.config.update({ count: 3 });
    assert.throws(() => first.config.update({ count: -1 }), /范围/);
    assert.deepEqual(await first.ui("read"), {
      settings: { saved: 2 }, config: { count: 3 }, events: [["config/changed", { count: 3 }]]
    });
    assert.deepEqual(first.config.reset(), { count: 1 });
    assert.deepEqual(await second.ui("read"), { settings: {}, config: { count: 1 }, events: [] });
  });

  it("真实面板桥处理握手、双向调用、权限和按会话推送，关闭后回收监听", async t => {
    const open = await build(t, {
      runtime: "service", permissions: ["ui/publish", "shell.toast"],
      panels: [{ id: "stats", title: "概览", ui: "ui.html", placement: "tool-tab" }]
    }, `import { runService, PluginError } from "${sdk}";
      await runService({ async uiCall({ host, method, params, sessionId }) {
        if (method !== "push") throw new PluginError("未知操作");
        await host.ui.publish("stats", sessionId, params);
        return { sessionId };
      }});`);
    const plugin = await open();
    const panel = plugin.panel("stats", "a");
    const other = plugin.panel("stats", "b");
    const states = [], others = [];
    let init;
    panel.onInit(value => { init = value; });
    panel.onState(value => states.push(value));
    other.onState(value => others.push(value));
    panel.ready();
    assert.deepEqual(await panel.getInit(), init);
    assert.equal(init.toolTabId, "plugin:demo:stats");
    assert.deepEqual(await panel.call("push", { n: 1 }), { sessionId: "a" });
    await panel.call("push", { n: 2 }, "b");
    assert.deepEqual(states, [{ n: 1 }]);
    assert.deepEqual(others, []);
    other.ready();
    assert.deepEqual(others, [{ n: 2 }]);
    await assert.rejects(panel.call("missing"), /未知操作/);
    assert.deepEqual(await panel.toast("完成"), { ok: true });
    assert.deepEqual(plugin.calls.at(-1), { method: "shell.toast", params: { text: "完成", level: "info" } });
    await assert.rejects(panel.sendPrompt("不要发出"), /未声明宿主权限/);
    await plugin.close();
    await assert.rejects(panel.call("push"), /disposed/);
    await assert.rejects(plugin.ui("push"), /已关闭/);
  });

  it("服务仅激活一次，单次取消不影响其他请求，关闭等待停用", async t => {
    const open = await build(t, { runtime: "service", commands: commands("signal", "wait") }, fixture("cancel-plugin"));
    const plugin = await open();
    await plugin.command("signal");
    await assert.rejects(plugin.command("wait", { cancelAfter: 100 }), { code: -32800 });
    assert.equal((await plugin.command("signal")).data.aborted, false);
    await plugin.close();
    assert.equal(plugin.stderr.match(/activate:start/g).length, 1);
    assert.match(plugin.stderr, /command:wait:abort true cancelled/);
    assert.match(plugin.stderr, /deactivate true/);
  });
});
