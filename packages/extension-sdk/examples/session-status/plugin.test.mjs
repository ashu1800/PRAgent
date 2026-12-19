import assert from "node:assert/strict";
import test from "node:test";
import { createPluginTest } from "@pragent/extension-sdk/testing";

// 先执行 npx pragent-plugin build，再运行 npx pragent-plugin test。
test("会话概览：命令和面板共用配置", async (t) => {
  const plugin = await createPluginTest("dist", { hostVersion: "1.0.9" });
  t.after(plugin.close);
  plugin.mock("sessions/loaded", { sessions: [
    { sessionId: "a", isRunning: true },
    { sessionId: "b", isRunning: false }
  ] });

  assert.deepEqual((await plugin.command("stats")).data, { total: 2, running: 1 });
  plugin.config.update({ onlyRunning: true });
  const panel = plugin.panel("stats");
  panel.ready();
  assert.deepEqual(await panel.call("stats"), { total: 1, running: 1, onlyRunning: true });
  assert.deepEqual((await plugin.command("stats")).data, { total: 1, running: 1 });
  await assert.rejects(panel.call("missing"), /未知面板操作/);
});
