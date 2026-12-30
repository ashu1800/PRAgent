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
const withDeadline = <T>(promise: Promise<T>, ms = 500): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("deadline exceeded")), ms)),
  ]);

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
    await assert.rejects(shared[0], /unavailable/);
    // 排队的无关任务不连坐：在新 Worker 上继续执行并完成。
    await wait(10);
    const lastSent = worker.sent.at(-1)!;
    assert.notEqual(lastSent.id, 4);
    worker.reply({ id: lastSent.id, kind: "highlight", result: "recovered" });
    assert.equal((await withDeadline(shared[1])).result, "recovered");
    queue.dispose();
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

  it("keeps unrelated queued documents on the worker when one document times out", async () => {
    const workers: StubWorker[] = [];
    const queue = createContentQueue(() => {
      const w = new StubWorker();
      workers.push(w);
      return w.asWorker();
    }, { timeoutMs: 20, retryMs: 0 });
    const shown = [[], [], []] as (string | null)[][];
    const docs = shown.map((out) => createMarkdownDocument((snap) => out.push(snap ? snap.source : null), queue, { retryDelayMs: 10, maxInfraRetries: 3 }));
    docs.forEach((doc, i) => doc.update({ source: `doc-${i}`, priority: "normal", streaming: true }));
    // Never reply on the first worker: doc-0 times out there after 20ms. Reply on all later workers.
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && shown.some((out) => !out.includes(`doc-${shown.indexOf(out)}`))) {
      for (const w of workers.slice(1)) {
        for (const msg of w.sent.filter((m) => m.kind === "markdown")) {
          w.reply({ id: msg.id, kind: "markdown", result: { kind: "tree", tree } });
        }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(shown[i], [`doc-${i}`], `doc-${i} should publish its tree via worker without null fallback, got ${JSON.stringify(shown[i])}`);
    }
    docs.forEach((doc) => doc.dispose());
    queue.dispose();
  });

  it("keeps pre-queued jobs running after a failure while rejecting new requests only during cooldown", async () => {
    let startCalls = 0;
    const worker = new StubWorker();
    const queue = createContentQueue(() => {
      startCalls += 1;
      if (startCalls === 1) throw new Error("worker blocked");
      return worker.asWorker();
    }, { retryMs: 120, timeoutMs: 200 });
    // Job 1 enters start() which throws; job 2 is queued behind it and must still run.
    const first = queue.request(highlight);
    const second = queue.request(highlight);
    await assert.rejects(first, /unavailable/);
    const duringCooldown = queue.request(highlight);
    await assert.rejects(duringCooldown, /cooling down/);
    // Job 2 should be dispatched on a new worker after the restart delay and complete.
    for (let i = 0; i < 50 && !worker.sent.some((m) => m.kind === "highlight"); i++) {
      await wait(10);
    }
    const sent = worker.sent.filter((m) => m.kind === "highlight").at(-1)!;
    assert.ok(sent && sent.kind === "highlight", "pre-queued job should be sent to the new worker");
    worker.reply({ id: sent.id, kind: "highlight", result: "after-restart" });
    assert.equal((await withDeadline(second)).result, "after-restart");
    queue.dispose();
  });

  it("retries a document after transient worker outage and resumes worker updates", async () => {
    const worker = new StubWorker();
    const queue = createContentQueue(() => worker.asWorker(), { retryMs: 0, timeoutMs: 500 });
    const published: (string | null)[] = [];
    const doc = createMarkdownDocument((snap) => published.push(snap?.source ?? null), queue, { retryDelayMs: 10, maxInfraRetries: 3 });
    doc.update({ source: "第一版", priority: "normal", streaming: true });
    await tick();
    worker.reply({ id: 1, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    assert.deepEqual(published, ["第一版"]);

    // Simulate transient failure (content failure excluded): reject next request as unavailable.
    const failingQueue = queue as unknown as { request: (...args: unknown[]) => Promise<unknown> };
    const origRequest = failingQueue.request.bind(queue);
    let failOnce = true;
    failingQueue.request = (task: unknown, opts: unknown) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error("Content worker unavailable"));
      }
      return origRequest(task, opts);
    };
    doc.update({ source: "第一版追加", priority: "normal", streaming: true });
    await wait(40);
    const mdSent = worker.sent.filter((m) => m.kind === "markdown").at(-1)!;
    worker.reply({ id: mdSent.id, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    doc.update({ source: "第一版追加后续", priority: "normal", streaming: true });
    await tick();
    const afterSent = worker.sent.filter((m) => m.kind === "markdown").at(-1)!;
    assert.notEqual(afterSent.id, mdSent.id, "document must still send updates to the worker after transient outage");
    worker.reply({ id: afterSent.id, kind: "markdown", result: { kind: "tree", tree } });
    await tick();
    assert.deepEqual(published, ["第一版", "第一版追加", "第一版追加后续"]);
    doc.dispose();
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
