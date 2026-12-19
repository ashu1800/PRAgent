import assert from "node:assert/strict";
import test from "node:test";
import { createPluginTest } from "@pragent/extension-sdk/testing";

// 先执行 npm run build，再运行 npm test。
test("会话概要服务：命令反向读取当前会话", async (t) => {
  const plugin = await createPluginTest("dist", { sessionId: "s1" });
  t.after(plugin.close);
  plugin.mock("session/info", {
    sessionId: "s1",
    cwd: "/tmp/demo",
    createdAt: "2026-01-01T00:00:00.000Z",
    createdAtMs: 1767225600000,
    name: "示例会话",
    activeProvider: "mock",
    activeModelId: "mock-model",
    thinkingLevel: "off",
    planMode: false,
    isRunning: true
  });

  const result = await plugin.command("info");
  assert.equal(result.message, "当前会话：示例会话（模型 mock-model）");
  assert.deepEqual(result.data, { sessionId: "s1", name: "示例会话", model: "mock-model", running: true });
  assert.deepEqual(plugin.calls.at(-1), { method: "session/info", params: { sessionId: "s1" } });
});
