import assert from "node:assert/strict";
import test from "node:test";
import { createPluginTest } from "@pragent/extension-sdk/testing";

// 先执行 npm run build，再运行 npm test。
test("文本统计工具：按参数返回内容与结构化结果", async (t) => {
  const plugin = await createPluginTest("dist");
  t.after(plugin.close);

  const result = await plugin.tool("text_stats", { text: "hello world\n你好" });
  assert.deepEqual(result.content, [{ type: "text", text: "共 14 个字符、3 个词、2 行。" }]);
  assert.deepEqual(result.details, { chars: 14, words: 3, lines: 2 });
  await assert.rejects(plugin.tool("text_stats", {}), /参数 text 必须是字符串/);
});
