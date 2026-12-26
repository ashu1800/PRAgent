import { strict as assert } from "node:assert";
import { test } from "node:test";
import { indexChat, visibleUsage } from "../src/lib/chatIndex.ts";
import { groupEntriesIntoTurns } from "../src/lib/chatTurns.ts";
import type { DisplayEntry } from "../src/types/ipc.ts";

const user = (id: string, text = id): DisplayEntry => ({ kind: "message", id, timestamp: "", message: {
  role: "user", timestamp: 1, content: [{ type: "text", text }],
} });
const result = (id: string, toolCallId = id): DisplayEntry => ({ kind: "message", id, timestamp: "", message: {
  role: "toolResult", timestamp: 1, toolName: "read", toolCallId, isError: false, content: [{ type: "text", text: id }],
} });

test("增量工具索引支持同名调用、跨层合并及旧快照隔离", () => {
  let index = indexChat([user("u1"), result("first", "__proto__"), user("u2")]);
  const first = index;
  for (let i = 0; i < 100; i++) index = indexChat([...index.source, result(String(i))], index);
  index = indexChat([...index.source, result("last", "__proto__")], index);
  assert.equal(index.toolResultMap.__proto__.entryId, "last");
  assert.equal(first.toolResultMap.__proto__.entryId, "first");
  assert.equal(first.toolResultMap[0], undefined);
  assert.equal(index.toolResultMap[0].entryId, "0");
  assert.equal(index.turns[0], first.turns[0]);
  assert.equal(first.turns[1].entries.length, 1);
  assert.deepEqual(index.turns, groupEntriesIntoTurns([...index.source]));
  const replaced = indexChat([user("u1", "已修改"), result("second")], index);
  assert.equal(replaced.toolResultMap[0], undefined);
  assert.notEqual(replaced.turns[0], first.turns[0]);
});

test("跨轮追加复用历史配对，迟到结果与重复 ID 刷新旧卡片且不改旧快照", () => {
  let reads = 0;
  const call = (id: string, key: string): DisplayEntry => ({ kind: "message", id, timestamp: "", message: {
    role: "assistant", model: "m", timestamp: 1, api: "openai-completions", provider: "p",
    get content() {
      reads++;
      return [{ type: "toolCall" as const, id: key, name: "read", arguments: {} }];
    },
  } });
  const first = indexChat([user("u"), call("old", "__proto__"), call("late", "pending"),
    result("first", "__proto__"), user("next"), call("current", "new")]);
  reads = 0;
  let index = indexChat([...first.source, result("now", "new")], first);
  for (let i = 0; i < 64; i++) index = indexChat([...index.source, result(`r${i}`)], index);
  assert.equal(reads, 0);
  assert.equal(index.historyResults, first.historyResults);
  const late = indexChat([...index.source, result("arrived", "pending")], index);
  assert.equal(late.historyResults.pending.entryId, "arrived");
  assert.equal(first.historyResults.pending, undefined);
  const duplicate = indexChat([...late.source, call("again", "__proto__"), result("updated", "__proto__")], late);
  assert.equal(duplicate.historyResults.__proto__.entryId, "updated");
  assert.equal(first.historyResults.__proto__.entryId, "first");
  assert.equal(indexChat([user("other")], duplicate).historyResults.pending, undefined);
});

test("已完成与运行中用量独立；隐藏通知不创建新轮次", () => {
  const assistant = { kind: "message", id: "a", timestamp: "", message: { role: "assistant", model: "m", timestamp: 1,
    api: "openai-completions", provider: "p", content: [], usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6 } } } as DisplayEntry;
  const first = indexChat([user("u"), assistant]);
  const index = indexChat([...first.source, user("job", "<background_job_completed id='j'></background_job_completed>"), { ...assistant, id: "b" }], first);
  assert.equal(index.count, 3);
  assert.equal(index.turns.length, 1);
  assert.equal(visibleUsage(index, true).b, undefined);
  assert.equal(visibleUsage(index, false).b.input, 6);
  assert.equal(visibleUsage(first, false).a.input, 3);
  assert.equal(indexChat([...index.source, user("next")], index).usage.b.output, 4);
});
