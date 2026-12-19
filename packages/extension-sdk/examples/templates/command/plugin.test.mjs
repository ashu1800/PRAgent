import assert from "node:assert/strict";
import test from "node:test";
import { createPluginTest } from "@pragent/extension-sdk/testing";

// 先执行 npm run build，再运行 npm test。
test("文本统计：命令返回字符、词与行数", async (t) => {
  const plugin = await createPluginTest("dist");
  t.after(plugin.close);

  const result = await plugin.command("count", { args: "hello world\n你好" });
  assert.equal(result.message, "共 14 个字符、3 个词、2 行。");
  assert.deepEqual(result.data, { chars: 14, words: 3, lines: 2 });
  await assert.rejects(plugin.command("count", { args: "   " }), /要统计的文本/);
});
