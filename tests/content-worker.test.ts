import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createContentQueue } from "../src/lib/content/client.ts";
import { createMarkdownDocument, shouldParseInWorker } from "../src/lib/content/document.ts";
import { observeContentPerformance } from "../src/lib/content/performance.ts";
import type { ContentRequest, ContentResponse, ContentTask, TaskPriority } from "../src/lib/content/protocol.ts";

class StubWorker {
  sent: ContentRequest[] = [];
  terminated = false;
  onmessage?: (event: { data: ContentResponse }) => void;
  onmessageerror?: () => void;
  postMessage(data: ContentRequest) { this.sent.push(data); }
  terminate() { this.terminated = true; }
  reply(data: ContentResponse) { this.onmessage?.({ data }); }
  asWorker() { return this as unknown as Worker; }
}

const tree = { type: "root", children: [] } as const;
const highlight: ContentTask = { kind: "highlight", input: { code: "1", lang: "js", themeName: "vesper", surface: "chat" } };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("shared content worker", () => {
  it("rechecks viewport priority, cancels queued work and ignores unrelated replies", async () => {
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker());
    const abort = new AbortController();
    const first = queue.request(highlight, { priority: "visible" });
    let level: TaskPriority = "background";
    const second = queue.request(highlight, { priority: () => level });
    const third = queue.request(highlight);
    const fourth = queue.request(highlight, { signal: abort.signal });
    abort.abort();
    await assert.rejects(fourth, { name: "AbortError" });
    assert.deepEqual(worker.sent.map((job) => job.id), [1]);
    worker.reply({ id: 90, kind: "failure" });
    level = "visible";
    for (const id of [1, 2, 3]) {
      assert.equal(worker.sent.length, id);
      assert.equal(worker.sent.at(-1)?.id, id);
      worker.reply({ id, kind: "highlight", result: "ready" });
      await tick();
    }
    await Promise.all([first, second, third]);
    queue.dispose();
    assert.equal(worker.terminated, true);
  });

  it("keeps one executing job on abort and discards the previous theme", async () => {
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker());
    const cancel = new AbortController();
    const old = queue.request(highlight, { signal: cancel.signal });
    await tick();
    cancel.abort();
    await assert.rejects(old, { name: "AbortError" });
    const next = queue.request(highlight);
    await tick();
    assert.equal(worker.sent.length, 1);
    worker.reply({ id: 1, kind: "highlight", result: "old" });
    await tick();
    worker.reply({ id: 2, kind: "highlight", result: "new" });
    assert.equal((await next).result, "new");
    queue.dispose();
  });

  it("handles startup errors, timeouts, retry, idle release and message errors", async () => {
    let attempts = 0;
    const worker = new StubWorker();
    const queue = createContentQueue(() => {
      if (++attempts === 1) throw new Error("blocked");
      return worker.asWorker();
    }, { idleMs: 5, timeoutMs: 20, retryMs: 0 });
    await assert.rejects(queue.request(highlight), /unavailable/);
    await assert.rejects(queue.request(highlight), /unavailable/);
    const retry = queue.request(highlight);
    await tick();
    worker.reply({ kind: "highlight", result: null, id: 3 });
    await retry;
    worker.terminated = false;
    await wait(30);
    assert.ok(worker.terminated);
    const shared = [queue.request(highlight), queue.request(highlight)];
    await tick();
    worker.onmessageerror!();
    for (const task of shared) await assert.rejects(task, /unavailable/);
    assert.equal(attempts, 4);
  });

  it("coalesces rapid updates, resends evicted bases and rejects stale replacements", async () => {
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker());
    const shown: (string | undefined)[] = [];
    const timings: string[] = [];
    const stop = observeContentPerformance((phase) => timings.push(phase));
    const doc = createMarkdownDocument((snap) => shown.push(snap?.source), queue);
    const update = (source: string) => doc.update({ source, priority: "visible", streaming: true });
    update("1");
    for (let i = 2; i <= 100; i++) update("1".repeat(i));
    await tick();
    worker.reply({ id: 1, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    const delta = worker.sent.at(-1)!.input;
    assert.equal(delta.base, 1);
    assert.equal(delta.delta, "1".repeat(99));
    worker.reply({ id: 2, kind: "markdown", result: { kind: "reset" } });
    await tick();
    assert.equal(worker.sent.at(-1)!.input.base, 0);
    assert.equal(worker.sent.at(-1)!.input.delta.length, 100);
    update("新消息");
    worker.reply({ id: 3, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    assert.deepEqual(shown, ["1"]);
    assert.equal(worker.sent.at(-1)!.input.base, 0);
    worker.reply({ id: 4, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    assert.deepEqual(shown, ["1", "新消息"]);
    update("新消息后缀");
    await tick();
    doc.dispose();
    worker.reply({ id: 5, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    assert.equal(worker.sent.at(-1)?.kind, "release");
    assert.deepEqual(shown, ["1", "新消息"]);
    stop();
    assert.equal(timings.filter((phase) => phase === "worker").length, 5);
    assert.equal(timings.includes("patch"), false);
    queue.dispose();
  });

  it("isolates interleaved agent documents and drops background work when switching agents", async () => {
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker());
    const shown: string[] = [];
    const docs = Array.from({ length: 8 }, () => createMarkdownDocument((snapshot) => {
      if (snapshot) shown.push(snapshot.source);
    }, queue));
    docs.forEach((doc, index) => doc.update({ source: `agent-${index}`, priority: index === 7 ? "visible" : "background", streaming: true }));
    await tick();
    docs[1].dispose();
    for (const id of [8, 1, 3, 4, 5, 6, 7]) {
      const sent = worker.sent.filter((item) => item.kind === "markdown").at(-1)!;
      assert.equal(sent.id, id);
      worker.reply({ id, kind: "markdown", result: { kind: "tree", tree } });
      await tick();
    }
    assert.deepEqual(shown, [7, 0, 2, 3, 4, 5, 6].map((i) => `agent-${i}`));
    docs.forEach((doc) => doc.dispose());
    queue.dispose();
  });

  it("does not start a worker for short text, and falls back once after parse failure", async () => {
    assert.equal(shouldParseInWorker("马上显示", false), false);
    assert.equal(shouldParseInWorker("正文".repeat(500), false), false);
    assert.equal(shouldParseInWorker("x".repeat(100_001), false), true);
    assert.equal(shouldParseInWorker("| a | b |\n".repeat(100), false), true);
    assert.equal(shouldParseInWorker("$$\na^2+b^2\n$$\n".repeat(20), true), true);
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker());
    const results: unknown[] = [];
    const doc = createMarkdownDocument((value) => results.push(value), queue);
    doc.update({ source: "broken", priority: "normal", streaming: false });
    await tick();
    worker.reply({ id: 1, kind: "failure" });
    await tick();
    assert.deepEqual(results, [null]);
    assert.equal(worker.sent.at(-1)?.kind, "release");
    queue.dispose();
  });
});
