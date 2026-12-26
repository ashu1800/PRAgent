import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AssistantContentPart, DisplayEntry } from "../src/types/ipc.ts";
import type { TurnGroup } from "../src/lib/chatTurns.ts";
import {
  createTurnSearchController,
  createTurnSearchEngine,
  extractTurnSearchEntryParts,
  extractTurnSearchText,
  type TurnSearchResult,
  type TurnSearchWorkerLike,
  type TurnSearchWorkerRequest,
  type TurnSearchWorkerResponse,
} from "../src/lib/turnSearch.ts";

function userEntry(id: string, text: string): DisplayEntry {
  return {
    kind: "message",
    id,
    timestamp: "t",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  };
}

function assistantEntry(id: string, content: AssistantContentPart[]): DisplayEntry {
  return {
    kind: "message",
    id,
    timestamp: "t",
    message: {
      role: "assistant",
      content,
      api: "openai",
      provider: "provider",
      model: "model",
      timestamp: 1,
    },
  } as unknown as DisplayEntry;
}

function toolResultEntry(id: string, toolCallId: string, text: string): DisplayEntry {
  return {
    kind: "message",
    id,
    timestamp: "t",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 1,
    },
  } as unknown as DisplayEntry;
}

function bashEntry(id: string, command: string): DisplayEntry {
  return {
    kind: "bashExecution",
    id,
    timestamp: "t",
    command,
    output: "",
    cancelled: false,
    truncated: false,
    excludeFromContext: false,
  } as unknown as DisplayEntry;
}

interface ManualJob {
  id: number;
  run: () => void;
  dueAt: number;
}

/**
 * 测试用虚拟定时器：`flush()` 只执行到期的零延迟任务；watchdog/去抖延迟只有在
 * `advanse()` 推进虚拟时间后才会触发，因此能稳定断言竞态与回退。
 */
function createManualScheduler() {
  let nextId = 0;
  let nowMs = 0;
  let runCount = 0;
  const jobs = new Map<number, ManualJob>();

  function flushDue(limit: number): number {
    let steps = 0;
    while (jobs.size > 0 && steps < limit) {
      let next: ManualJob | null = null;
      for (const job of Array.from(jobs.values())) {
        if (job.dueAt > nowMs) continue;
        if (!next || job.id < next.id) next = job;
      }
      if (!next) break;
      jobs.delete(next.id);
      steps += 1;
      runCount += 1;
      next.run();
    }
    return steps;
  }

  return {
    schedule(run: () => void, delayMs: number): unknown {
      const id = ++nextId;
      jobs.set(id, { id, run, dueAt: nowMs + Math.max(0, delayMs) });
      return id;
    },
    cancelTimer(handle: unknown): void {
      jobs.delete(handle as number);
    },
    flush(limit = 20_000): number {
      return flushDue(limit);
    },
    advance(ms: number): void {
      nowMs += ms;
    },
    now: (): number => nowMs,
    runs: (): number => runCount,
    pending: (): number => jobs.size,
  };
}

class StubSearchWorker {
  sent: TurnSearchWorkerRequest[] = [];
  terminated = false;
  onmessage: ((event: { data: TurnSearchWorkerResponse }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  onerror: ((event?: { preventDefault?: () => void }) => void) | null = null;

  postMessage(message: TurnSearchWorkerRequest): void {
    this.sent.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(result: TurnSearchWorkerResponse): void {
    if (this.onmessage) this.onmessage({ data: result });
  }

  asWorker(): TurnSearchWorkerLike {
    return this as unknown as TurnSearchWorkerLike;
  }
}

interface TurnChunkRecord {
  text: string;
  first: boolean;
  last: boolean;
}

function turnChunks(worker: StubSearchWorker, id: string): TurnChunkRecord[] {
  const chunks: TurnChunkRecord[] = [];
  for (const message of worker.sent) {
    if (message.kind === "turn" && message.id === id) {
      chunks.push({ text: message.text, first: message.first, last: message.last });
    }
  }
  return chunks;
}

function joinTurnChunks(worker: StubSearchWorker, id: string): string {
  let text = "";
  for (const message of worker.sent) {
    if (message.kind === "turn" && message.id === id) text += message.text;
  }
  return text;
}

function allTurnMessages(worker: StubSearchWorker): number {
  let count = 0;
  for (const message of worker.sent) {
    if (message.kind === "turn") count += 1;
  }
  return count;
}

interface SearchRecord {
  term: string;
  token: number;
}

function searchRequests(worker: StubSearchWorker): SearchRecord[] {
  const out: SearchRecord[] = [];
  for (const message of worker.sent) {
    if (message.kind === "search") out.push({ term: message.term, token: message.token });
  }
  return out;
}

function droppedIds(worker: StubSearchWorker): string[] {
  const out: string[] = [];
  for (const message of worker.sent) {
    if (message.kind === "drop") {
      for (const id of message.ids) out.push(id);
    }
  }
  return out;
}

describe("turn search", () => {
  it("preserves the original extraction semantics and incremental lowercased engine search", () => {
    const entries: DisplayEntry[] = [
      userEntry("u1", "Hello World"),
      assistantEntry("a1", [
        { type: "text", text: "Answer" },
        { type: "thinking", thinking: "Plan" },
        { type: "text", text: "" },
        {
          type: "toolCall",
          id: "call-1",
          name: "bash",
          arguments: { command: "Echo Hi", count: 3, empty: "", enabled: true },
        },
      ]),
      toolResultEntry("r1", "call-1", "RESULT"),
      bashEntry("b1", "ignored command"),
    ];

    assert.deepEqual(extractTurnSearchEntryParts(entries[3]), []);
    const text = extractTurnSearchText(entries);
    assert.equal(
      text,
      ["Hello World", "Answer", "Plan", "bash", "Echo Hi", "", "RESULT"].join("\n").toLowerCase(),
    );
    assert.ok(text.includes("echo hi"));
    assert.equal(text.includes("ignored"), false);

    // 分块喂入的引擎必须与整体小写语义一致，且能命中跨分块/空白界的词。
    const engine = createTurnSearchEngine();
    const raw = "First ΣΟΦΟΣ line\nSecond Line with ALPHA";
    for (let i = 0; i < raw.length; i += 5) {
      engine.push("t1", raw.slice(i, i + 5), i === 0, i + 5 >= raw.length);
    }
    assert.deepEqual(engine.search("σοφος"), ["t1"]);
    assert.deepEqual(engine.search("line\nsecond"), ["t1"]);
    assert.deepEqual(engine.search("alpha"), ["t1"]);
    assert.equal(engine.includes("t1", "first σοφος"), true);

    // 尚未收尾的尾串也能即时命中，并能跨“已切界前缀/尾串”边界。
    engine.push("t2", "Hello WOR", true, false);
    assert.equal(engine.includes("t2", "hello wor"), true);
    assert.equal(engine.includes("t2", "world"), false);
    engine.push("t2", "LD", false, true);
    assert.equal(engine.includes("t2", "world"), true);
    assert.deepEqual(engine.search("hello world"), ["t2"]);
    assert.deepEqual(engine.search(""), []);
  });

  it("incrementally extracts, appends streaming turns and replaces after rewind without resending unchanged turns", () => {
    const sched = createManualScheduler();
    const worker = new StubSearchWorker();
    let last: TurnSearchResult = { matches: [], pending: false };
    const controller = createTurnSearchController({
      onChange: (result) => listen(result),
      startWorker: () => worker.asWorker(),
      workerHealth: { failed: false },
      schedule: sched.schedule,
      cancelTimer: sched.cancelTimer,
      now: sched.now,
      chunckSize: 16,
      sliceBudgetMs: 0,
      debounceMs: 0,
    });
    function listen(result: TurnSearchResult): void {
      last = result;
    }

    const u1 = userEntry("u1", "Alpha");
    const u2 = userEntry("u2", "Beta");
    const turn1: TurnGroup = { id: "u1", entries: [u1] };
    const turn2: TurnGroup = { id: "u2", entries: [u2] };

    const imm = controller.update([turn1, turn2], "beta", true, "s1");
    assert.equal(imm.pending, true);
    assert.deepEqual(imm.matches, []);
    // 渲染同步阶段只排队，长文本不在这一帧抽取消写或序列化。
    assert.equal(worker.sent.length, 0);
    sched.flush();

    assert.equal(joinTurnChunks(worker, "u1"), "Alpha");
    assert.equal(joinTurnChunks(worker, "u2"), "Beta");
    assert.deepEqual(turnChunks(worker, "u1"), [{ text: "Alpha", first: true, last: true }]);
    const firstSearch = searchRequests(worker).at(-1)!;
    assert.equal(firstSearch.term, "beta");
    worker.reply({ kind: "result", term: "beta", token: firstSearch.token, ids: ["u2"] });
    assert.equal(last.pending, false);
    assert.deepEqual(last.matches, ["u2"]);

    // 流式追加：同一 TurnGroup 引用未变的 u1 不重送，u2 只追加新条目的片段。
    const a2 = assistantEntry("a2", [{ type: "text", text: "Gama " }]);
    const turn2b: TurnGroup = { id: "u2", entries: [u2, a2] };
    const immAppend = controller.update([turn1, turn2b], "beta", true, "s1");
    assert.equal(immAppend.pending, true);
    assert.deepEqual(immAppend.matches, ["u2"]); // 同关键词索引更新时保留上一次命中
    const turnCountBefore = allTurnMessages(worker);
    sched.flush();
    assert.equal(allTurnMessages(worker), turnCountBefore + 1); // 只追加了一条分块
    assert.deepEqual(turnChunks(worker, "u2"), [
      { text: "Beta", first: true, last: true },
      { text: "\nGama ", first: false, last: true },
    ]);
    const appendSearch = searchRequests(worker).at(-1)!;
    assert.equal(appendSearch.term, "beta");
    worker.reply({ kind: "result", term: "beta", token: appendSearch.token, ids: ["u2"] });
    assert.equal(last.pending, false);
    assert.deepEqual(last.matches, ["u2"]);

    // 只改关键词：不重送任何轮次文本，只发一个短搜索请求（去抖后）。
    const turnsBefore = allTurnMessages(worker);
    const searchesBefore = searchRequests(worker).length;
    const immTerm = controller.update([turn1, turn2b], "gama", true, "s1");
    assert.equal(immTerm.pending, true);
    assert.deepEqual(immTerm.matches, []);
    sched.flush();
    assert.equal(allTurnMessages(worker), turnsBefore);
    assert.equal(searchRequests(worker).length, searchesBefore + 1);
    const termSearch = searchRequests(worker).at(-1)!;
    assert.equal(termSearch.term, "gama");
    worker.reply({ kind: "result", term: "gama", token: termSearch.token, ids: ["u2"] });
    assert.deepEqual(last.matches, ["u2"]);
    assert.equal(last.pending, false);

    // 撤回并替换轮次文本：不能按旧前缀追加，需整轮替换；被移除的轮次通知丢弃。
    const u2r = userEntry("u2", "Rewritten");
    const turn2c: TurnGroup = { id: "u2", entries: [u2r] };
    const immRewind = controller.update([turn2c], "re", true, "s1");
    assert.equal(immRewind.pending, true);
    assert.deepEqual(immRewind.matches, []);
    sched.flush();
    assert.deepEqual(droppedIds(worker), ["u1"]);
    const replaced = turnChunks(worker, "u2").at(-1)!;
    assert.equal(replaced.first, true);
    assert.equal(joinTurnChunks(worker, "u2").endsWith("Rewritten"), true);
    const rewindSearch = searchRequests(worker).at(-1)!;
    assert.equal(rewindSearch.term, "re");
    worker.reply({ kind: "result", term: "re", token: rewindSearch.token, ids: ["u2"] });
    assert.deepEqual(last.matches, ["u2"]);
    assert.equal(last.pending, false);

    controller.dispose();
    assert.equal(worker.terminated, true);
  });

  it("drops stale replies, coalesces fast typing and cancels on close", () => {
    const sched = createManualScheduler();
    const worker = new StubSearchWorker();
    let last: TurnSearchResult = { matches: [], pending: false };
    const controller = createTurnSearchController({
      onChange: (result) => {
        last = result;
      },
      startWorker: () => worker.asWorker(),
      workerHealth: { failed: false },
      schedule: sched.schedule,
      cancelTimer: sched.cancelTimer,
      now: sched.now,
      chunckSize: 32,
      sliceBudgetMs: 0,
      debounceMs: 30,
    });
    const turns: TurnGroup[] = [
      { id: "a", entries: [userEntry("ua", "Alpha")] },
      { id: "b", entries: [userEntry("ub", "Beta")] },
      { id: "c", entries: [userEntry("uc", "Gama")] },
    ];

    controller.update(turns, "alpha", true, "s1");
    // 去抖延迟 30ms：推进虚拟时间后才发出搜索。
    assert.equal(searchRequests(worker).length, 0);
    sched.advance(35);
    sched.flush();
    const alphaSearch = searchRequests(worker).at(-1)!;
    assert.equal(alphaSearch.term, "alpha");
    const turnCountBefore = allTurnMessages(worker);

    // 快速连续输入：只有最终词发出，中间词被取消；轮次文本不重送。
    controller.update(turns, "be", true, "s1");
    controller.update(turns, "bet", true, "s1");
    const typed = controller.update(turns, "beta", true, "s1");
    assert.equal(typed.pending, true);
    assert.deepEqual(typed.matches, []);
    sched.advance(35);
    sched.flush();
    assert.equal(allTurnMessages(worker), turnCountBefore);
    const searches = searchRequests(worker);
    assert.equal(searches.length, 2);
    assert.equal(searches.at(-1)!.term, "beta");
    assert.ok(searches.at(-1)!.token > alphaSearch.token);

    // 旧关键词的迟到命中必须丢弃。
    last = { matches: [], pending: true };
    worker.reply({ kind: "result", term: "alpha", token: alphaSearch.token, ids: ["c"] });
    assert.deepEqual(last.matches, []);
    assert.equal(last.pending, true);
    worker.reply({ kind: "result", term: "beta", token: searches.at(-1)!.token, ids: ["b"] });
    assert.deepEqual(last.matches, ["b"]);
    assert.equal(last.pending, false);

    // 下一次输入在渲染当帧就清掉旧命中并置 pending；旧 token 的重复回复仍被忽略。
    const next = controller.update(turns, "gama", true, "s1");
    assert.equal(next.pending, true);
    assert.deepEqual(next.matches, []);
    worker.reply({ kind: "result", term: "beta", token: searches.at(-1)!.token, ids: ["b"] });
    assert.deepEqual(last.matches, ["b"]); // 未被迟到回复改写
    assert.equal(last.pending, false);
    sched.advance(35);
    sched.flush();
    const gamaSearch = searchRequests(worker).at(-1)!;
    assert.equal(gamaSearch.term, "gama");
    worker.reply({ kind: "result", term: "gama", token: gamaSearch.token, ids: ["c"] });
    assert.deepEqual(last.matches, ["c"]);
    assert.equal(last.pending, false);

    // 关闭查找：立刻返回空结果，终止 Worker 并取消未到期定时器。
    const closed = controller.update(turns, "gama", false, "s1");
    assert.deepEqual(closed, { matches: [], pending: false });
    assert.equal(worker.terminated, true);
    assert.equal(sched.flush(), 0);
    controller.dispose();
  });

  it("chunks long text across slices instead of blocking the render or serializing whole text", () => {
    const sched = createManualScheduler();
    const worker = new StubSearchWorker();
    let last: TurnSearchResult = { matches: [], pending: false };
    const controller = createTurnSearchController({
      onChange: (result) => {
        last = result;
      },
      startWorker: () => worker.asWorker(),
      workerHealth: { failed: false },
      schedule: sched.schedule,
      cancelTimer: sched.cancelTimer,
      now: sched.now,
      chunckSize: 37,
      sliceBudgetMs: 0,
      debounceMs: 0,
    });
    const raw = "Alpha beta gama delta ".repeat(120) + "needle";
    const turns: TurnGroup[] = [{ id: "long", entries: [userEntry("ul", raw)] }];

    const imm = controller.update(turns, "needle", true, "s1");
    assert.equal(imm.pending, true);
    assert.equal(worker.sent.length, 0); // 长文本不随渲染同步序列化
    assert.equal(sched.runs(), 0);

    const runs = sched.flush();
    assert.equal(runs > 4, true); // 多时间片
    const chunks = turnChunks(worker, "long");
    assert.equal(chunks.length > 4, true);
    for (const chunk of chunks) {
      assert.equal(chunk.text.length <= 37, true);
    }
    assert.equal(chunks[0].first, true);
    assert.equal(chunks.at(-1)!.last, true);
    assert.equal(joinTurnChunks(worker, "long"), raw);
    const search = searchRequests(worker).at(-1)!;
    assert.equal(search.term, "needle");
    worker.reply({ kind: "result", term: "needle", token: search.token, ids: ["long"] });
    assert.deepEqual(last.matches, ["long"]);
    assert.equal(last.pending, false);
    controller.dispose();
  });

  it("resets on session switch and skips search for empty terms", () => {
    const sched = createManualScheduler();
    const workers: StubSearchWorker[] = [];
    let last: TurnSearchResult = { matches: [], pending: false };
    const controller = createTurnSearchController({
      onChange: (result) => {
        last = result;
      },
      startWorker: () => {
        const created = new StubSearchWorker();
        workers.push(created);
        return created.asWorker();
      },
      workerHealth: { failed: false },
      schedule: sched.schedule,
      cancelTimer: sched.cancelTimer,
      now: sched.now,
      chunckSize: 32,
      sliceBudgetMs: 0,
      debounceMs: 0,
    });
    const s1Turns: TurnGroup[] = [{ id: "s1-t", entries: [userEntry("s1-u", "Alpha")] }];

    // 空词不创建 Worker、不排队查找。
    const empty = controller.update(s1Turns, "   ", true, "session-1");
    assert.deepEqual(empty, { matches: [], pending: false });
    assert.equal(workers.length, 0);
    assert.equal(sched.flush(), 0);

    controller.update(s1Turns, "alpha", true, "session-1");
    sched.flush();
    assert.equal(workers.length, 1);
    const worker1 = workers[0];
    const search1 = searchRequests(worker1).at(-1)!;

    // 切换会话：旧 Worker 立即终止，旧会话迟到回复不能带进新会话。
    const s2Turns: TurnGroup[] = [{ id: "s2-t", entries: [userEntry("s2-u", "Alpha two")] }];
    const switched = controller.update(s2Turns, "alpha", true, "session-2");
    assert.equal(switched.pending, true);
    assert.deepEqual(switched.matches, []);
    assert.equal(worker1.terminated, true);
    worker1.reply({ kind: "result", term: "alpha", token: search1.token, ids: ["s1-t"] });
    assert.deepEqual(last.matches, []);

    sched.flush();
    assert.equal(workers.length, 2);
    const worker2 = workers[1];
    const chunks = turnChunks(worker2, "s2-t");
    assert.equal(chunks.length > 0, true);
    assert.equal(chunks[0].first, true);
    const search2 = searchRequests(worker2).at(-1)!;
    worker2.reply({ kind: "result", term: "alpha", token: search2.token, ids: ["s2-t"] });
    assert.deepEqual(last.matches, ["s2-t"]);
    assert.equal(last.pending, false);

    // 清空关键词当帧返回空并忽略在途回复；保留索引不再发搜索。
    const searchesBefore = searchRequests(worker2).length;
    const cleared = controller.update(s2Turns, "", true, "session-2");
    assert.deepEqual(cleared, { matches: [], pending: false });
    worker2.reply({ kind: "result", term: "alpha", token: search2.token, ids: ["bogus"] });
    assert.deepEqual(last.matches, ["s2-t"]);
    sched.flush();
    assert.equal(searchRequests(worker2).length, searchesBefore);

    controller.dispose();
    assert.equal(worker2.terminated, true);
  });

  it("falls back to chunked main-thread search on Worker start failure, crash or timeout", () => {
    // 1) 启动即失败（WebView2 等模块 Worker 不可用路径）。
    const sched = createManualScheduler();
    const health = { failed: false };
    let last: TurnSearchResult = { matches: [], pending: false };
    let starts = 0;
    const controller = createTurnSearchController({
      onChange: (result) => {
        last = result;
      },
      startWorker: () => {
        starts += 1;
        throw new Error("worker blocked");
      },
      workerHealth: health,
      schedule: sched.schedule,
      cancelTimer: sched.cancelTimer,
      now: sched.now,
      chunckSize: 5,
      sliceBudgetMs: 0,
      debounceMs: 0,
    });
    const turns: TurnGroup[] = [{ id: "t1", entries: [userEntry("u1", "Alpha beta gama delta epsilon")] }];
    const imm = controller.update(turns, "delta", true, "s");
    assert.equal(imm.pending, true);
    assert.deepEqual(imm.matches, []);
    assert.equal(starts, 0); // 渲染同步阶段不启动 Worker
    assert.equal(sched.runs(), 0);
    const runs = sched.flush();
    assert.equal(starts, 1);
    assert.equal(health.failed, true);
    assert.equal(runs > 2, true); // 抽取与查找均分片，不阻塞主线程
    assert.equal(last.pending, false);
    assert.deepEqual(last.matches, ["t1"]);
    controller.dispose();

    // 2) 健康位记住失败：后续会话不再反复创建 Worker。
    const sched2 = createManualScheduler();
    let last2: TurnSearchResult = { matches: [], pending: false };
    let starts2 = 0;
    const controller2 = createTurnSearchController({
      onChange: (result) => {
        last2 = result;
      },
      startWorker: () => {
        starts2 += 1;
        return new StubSearchWorker().asWorker();
      },
      workerHealth: health,
      schedule: sched2.schedule,
      cancelTimer: sched2.cancelTimer,
      now: sched2.now,
      chunckSize: 5,
      sliceBudgetMs: 0,
      debounceMs: 0,
    });
    controller2.update(turns, "epsilon", true, "s2");
    sched2.flush();
    assert.equal(starts2, 0);
    assert.equal(last2.pending, false);
    assert.deepEqual(last2.matches, ["t1"]);
    controller2.dispose();

    // 3) 已启动 Worker 异常后回退到本地索引重建。
    const sched3 = createManualScheduler();
    const worker = new StubSearchWorker();
    const health3 = { failed: false };
    let last3: TurnSearchResult = { matches: [], pending: false };
    const controller3 = createTurnSearchController({
      onChange: (result) => {
        last3 = result;
      },
      startWorker: () => worker.asWorker(),
      workerHealth: health3,
      schedule: sched3.schedule,
      cancelTimer: sched3.cancelTimer,
      now: sched3.now,
      chunckSize: 6,
      sliceBudgetMs: 0,
      debounceMs: 0,
      workerTimeoutMs: 123,
    });
    const turns3: TurnGroup[] = [
      { id: "a", entries: [userEntry("ua", "Alpha")] },
      { id: "b", entries: [userEntry("ub", "Beta two")] },
    ];
    controller3.update(turns3, "beta", true, "s3");
    sched3.flush();
    const crashedSearch = searchRequests(worker).at(-1)!;
    assert.equal(crashedSearch.term, "beta");
    assert.equal(health3.failed, false);
    if (worker.onerror) worker.onerror({});
    assert.equal(worker.terminated, true);
    assert.equal(health3.failed, true);
    sched3.flush();
    assert.equal(last3.pending, false);
    assert.deepEqual(last3.matches, ["b"]);
    controller3.dispose();

    // 4) Worker 静默超时（例如 WebView2 不投递消息）也会回退，不会永远 pending。
    const sched4 = createManualScheduler();
    const silent = new StubSearchWorker();
    const health4 = { failed: false };
    let last4: TurnSearchResult = { matches: [], pending: false };
    const controller4 = createTurnSearchController({
      onChange: (result) => {
        last4 = result;
      },
      startWorker: () => silent.asWorker(),
      workerHealth: health4,
      schedule: sched4.schedule,
      cancelTimer: sched4.cancelTimer,
      now: sched4.now,
      chunckSize: 6,
      sliceBudgetMs: 0,
      debounceMs: 0,
      workerTimeoutMs: 100,
    });
    controller4.update(turns3, "alpha", true, "s4");
    sched4.flush();
    assert.equal(searchRequests(silent).at(-1)!.term, "alpha");
    assert.equal(health4.failed, false);
    sched4.advance(150);
    sched4.flush();
    assert.equal(silent.terminated, true);
    assert.equal(health4.failed, true);
    assert.deepEqual(last4.matches, ["a"]);
    assert.equal(last4.pending, false);
    controller4.dispose();
  });
});
