import { openMainView } from "./main-view-helpers";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { pickOption } from "./select-helpers";

// Behaviour regressions from docs/06 §5.3, run against the browser IPC mock.
// They guard fixes from the 2026-11-27 review so the view-layer rewrite can't silently undo them.

type Probe = { calls: string[]; activeRuns: number; turnRenders?: Record<string, number>; approvalDecisions?: Array<{ approved: boolean; feedback?: string; observationId?: string }> };

const probe = async (page: Page) => {
  // The mock bridge is installed asynchronously before the first render; wait for it instead
  // of reading `window.__PRAGENT_MOCK__` mid-initialization (or after a dev-server reload).
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  return page.evaluate(() => window.__PRAGENT_MOCK__ as unknown as Probe);
};
const callCount = async (page: Page, cmd: string) => (await probe(page)).calls.filter((c) => c === cmd).length;

/** Distance in px between the chat scroller's viewport bottom and its content bottom. */
const scrollMetrics = (page: Page) =>
  page.evaluate(() => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) throw new Error("chat scroll container not found");
    return {
      scrollTop: el.scrollTop,
      distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
    };
  });
const distanceFromBottom = async (page: Page) => (await scrollMetrics(page)).distanceFromBottom;

const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const composer = (page: Page) => page.locator("[data-composer-input]");

async function open(page: Page, query: string) {
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
}

async function waitForRunsToFinish(page: Page) {
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 20_000 }).toBe(0);
}

test("cache diagnostics clear after recovery and can be dismissed as a toast", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const release = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    window.__PRAGENT_MOCK__!.beforeReply = gate.promise;
    return gate.resolve;
  });
  const composerInput = composer(page);
  await composerInput.fill("缓存诊断回归测试");
  await composerInput.press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  const warning = page.locator('[data-toast-tone="warning"]').filter({ hasText: "提示缓存表现异常" });
  const sessionId = await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const id = useSessionStore.getState().current!.sessionId;
    const accepted = window.__PRAGENT_MOCK__!.emitAgentEvent!(id, {
      type: "cacheWarning", kind: "tokenizer_ratio_shift", message: "confirmed",
    });
    if (!accepted) throw new Error("mock run is not active");
    return id;
  });
  expect(sessionId).toBeTruthy();
  await expect(warning).toBeVisible();
  await expect(page.locator(".pragent-toast-stack")).toHaveCSS("position", "fixed");
  await page.evaluate(async () => {
    const { appToast } = await import("/src/lib/toast.ts");
    for (let index = 0; index < 5; index += 1) {
      appToast.info(`缓存通知旁路 ${index}`, { durationMs: 10_000 });
    }
  });
  await expect(warning).toBeVisible();
  await page.evaluate((id) => {
    window.__PRAGENT_MOCK__!.emitAgentEvent!(id, { type: "cacheWarning", kind: "cache_recovered", message: "" });
  }, sessionId);
  await expect(warning).toHaveCount(0);
  await page.evaluate((id) => {
    window.__PRAGENT_MOCK__!.emitAgentEvent!(id, {
      type: "cacheWarning", kind: "tokenizer_ratio_shift", message: "confirmed again",
    });
  }, sessionId);
  await expect(warning).toBeVisible();
  await release.evaluate((resolve) => resolve());
  await waitForRunsToFinish(page);
  await expect(warning).toBeVisible();
  await warning.getByRole("button", { name: "关闭" }).click();
  await expect(warning).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    return useSessionStore.getState().cacheWarning;
  })).toBeNull();
});

test("desktop zoom keeps a pinned chat at the tail but preserves a reader's position", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  const scroller = page.locator(".pragent-chat-scroll");
  // WebView2 缩放时可能在 ResizeObserver 之前发送一次亚像素滚动通知。
  const shrink = (ctrlWheel: boolean) => scroller.evaluate(async (el, wheel) => {
    if (wheel) el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true, deltaY: -120 }));
    const before = el.clientHeight;
    el.style.flex = `0 0 ${before - 120}px`;
    if (!wheel) el.dispatchEvent(new Event("scroll"));
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    return before - el.clientHeight;
  }, ctrlWheel);
  for (const ctrlWheel of [false, true]) {
    expect(await shrink(ctrlWheel)).toBe(120);
    await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
    await expect(page.getByRole("button", { name: "回到底部" })).toBeHidden();
  }
  await scroller.evaluate((el) => { el.scrollTop -= 1300; });
  await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
  const { scrollTop } = await scrollMetrics(page);
  expect(await shrink(false)).toBe(120);
  expect((await scrollMetrics(page)).scrollTop).toBe(scrollTop);
  expect(await distanceFromBottom(page)).toBeGreaterThan(1300);
});

test("chat stays pinned to the bottom while a reply streams", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);

  await composer(page).fill("继续检查下一个模块");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(600);
    expect(await distanceFromBottom(page)).toBeLessThan(4);
  }
  await waitForRunsToFinish(page);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

for (const palettePreset of ["aurora", "dusk"]) {
  test(`${palettePreset} keeps the editor focused through a mouse send and accepts the next draft`, async ({ page }) => {
    await page.addInitScript((palettePreset) => {
      localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset }));
    }, palettePreset);
    await open(page, "scenario=long&theme=dark&speed=slow");
    await expect(page.locator("html")).toHaveAttribute("data-palette", palettePreset);
    const editor = composer(page);
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    const draft = "鼠标发送后继续输入";
    await editor.fill(draft);
    const before = await callCount(page, "agent_prompt");

    // Pressing and dragging away cancels the click without changing the draft or focus.
    await send.hover();
    await page.mouse.down();
    await page.mouse.move(10, 10);
    await page.mouse.up();
    expect(await callCount(page, "agent_prompt")).toBe(before);
    await expect(editor).toHaveText(draft);
    await expect(editor).toBeFocused();

    await send.click();
    await expect.poll(() => callCount(page, "agent_prompt")).toBe(before + 1);
    await expect(editor).toBeFocused();
    await page.keyboard.insertText("下一条草稿");
    await expect(editor).toHaveText("下一条草稿");
    await expect(page.locator("[data-turn-id]").last()).toContainText(draft);
  });
}

test("aurora composer stays on one vertical pixel while thinking streams", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");

  await composer(page).fill("长思考：正文输出时检查输入框位置");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  // The slow mock can spend the entire sampling window waiting for the first packet.
  const thinking = page.locator('[data-thinking-streaming="true"]');
  await expect(thinking).toContainText("第 1 段推理", { timeout: 15_000 });
  const motion = await thinking.evaluate(async (body) => {
    const samples: Array<{ shell: number; seat: number; input: number; actions: number; bottomGap: number }> = [];
    const start = performance.now();
    let last = start, maxFrameMs = 0;
    while (last - start < 3_600 || samples.length <= 120) {
      const now = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      if (now - start > 10_000 || !body.isConnected || !body.hasAttribute("data-thinking-streaming")) break;
      maxFrameMs = Math.max(maxFrameMs, now - last);
      last = now;
      const shell = document.querySelector<HTMLElement>(".pragent-composer-shell")?.getBoundingClientRect();
      const seat = document.querySelector<HTMLElement>(".dsw-composer-seat")?.getBoundingClientRect();
      const input = document.querySelector<HTMLElement>("[data-composer-input]")?.getBoundingClientRect();
      const actions = document.querySelector<HTMLElement>(".pragent-composer-actions")?.getBoundingClientRect();
      const scroller = document.querySelector<HTMLElement>(".pragent-chat-scroll");
      if (shell && seat && input && actions && scroller) {
        samples.push({
          shell: shell.top,
          seat: seat.top,
          input: input.top,
          actions: actions.top,
          bottomGap: scroller.getBoundingClientRect().bottom - seat.bottom,
        });
      }
    }
    const range = (key: keyof (typeof samples)[number]) => {
      const values = samples.map((sample) => sample[key]);
      return values.length ? Math.max(...values) - Math.min(...values) : Number.POSITIVE_INFINITY;
    };
    return {
      count: samples.length, maxFrameMs, elapsedMs: last - start,
      shell: range("shell"),
      seat: range("seat"),
      input: range("input"),
      actions: range("actions"),
      bottomGap: range("bottomGap"),
    };
  });

  await test.info().attach("composer-frame-metrics", { body: JSON.stringify(motion), contentType: "application/json" });
  expect(motion.count).toBeGreaterThan(120);
  expect(motion.elapsedMs).toBeGreaterThanOrEqual(3_600);
  expect(motion.shell).toBeLessThanOrEqual(0.1);
  expect(motion.seat).toBeLessThanOrEqual(0.1);
  expect(motion.input).toBeLessThanOrEqual(0.1);
  expect(motion.actions).toBeLessThanOrEqual(0.1);
  expect(motion.bottomGap).toBeLessThanOrEqual(0.1);
  expect(await distanceFromBottom(page)).toBeLessThan(4);
});

async function startFastStream(page: Page) {
  return page.evaluateHandle(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    // Control only packet delivery. The live store, rendering, animations and scroll handling run normally.
    const originalPrompt = api.agentPrompt;
    let emit!: (event: import("../../src/types/ipc").AgentStreamEvent) => void;
    api.agentPrompt = async (sessionId, _text, _images, _mode, onEvent) => {
      emit = onEvent;
      emit({ type: "runStarted", sessionId, runId: "fast-stream" });
      emit({ type: "turnStarted", turnIndex: 0 });
      emit({ type: "messageStart", entryId: "fast-reply", role: "assistant" });
      emit({ type: "thinkingStart", contentIndex: 0 });
      return { runId: "fast-stream", queued: false };
    };
    try {
      await useSessionStore.getState().sendPrompt("高速换行回归", [], "normal");
    } finally {
      api.agentPrompt = originalPrompt;
    }
    return emit;
  });
}

test("aurora fast streaming advances both thinking and prose through soft wraps", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  const text = "快速输出时检查每一行文字，确保自动换行平稳，后续内容按原顺序显示。".repeat(48);
  const stream = await startFastStream(page);
  const metrics = await stream.evaluate(async (emit, text) => {
    const measure = async (thinking: boolean) => {
      // The thinking viewport stops growing at 260px. Measure its unclipped child instead.
      const selector = thinking ? '[data-thinking-streaming="true"] > div' : '[data-stream-answer] .prose-dsh';
      const result = {
        updates: 0, wraps: 0, maxLines: 0, maxStep: 0, maxGapMs: 0, maxFrameMs: 0,
        readyFrames: 0, idleFrames: 0, maxIdleFrames: 0, movingFrames: 0, maxMovePx: 0, inputDrift: 0,
      };
      const input = document.querySelector<HTMLElement>("[data-composer-input]")!;
      const inputTop = input.getBoundingClientRect().top;
      let lastPosition: number | undefined;
      let sent = 0, shown = 0, height = 0, idle = 0;
      let lastFrame = 0, lastUpdate = 0, nextPacket = 0;
      const deadline = performance.now() + 10_000;
      while (shown < text.length) {
        const now = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        if (now > deadline) throw new Error(`${selector} stopped at ${shown}/${sent}`);
        // Only count data available before this frame. New deltas first enter the store's rAF buffer.
        const ready = sent - shown > 16;
        if (sent < text.length && now >= nextPacket) {
          const delta = text.slice(sent, sent + 72);
          emit({ type: thinking ? "thinkingDelta" : "textDelta", contentIndex: thinking ? 0 : 1, delta });
          sent += delta.length;
          nextPacket = now + 80;
        }
        const body = document.querySelector<HTMLElement>(selector);
        if (!body?.textContent) continue;
        const visible = body.textContent;
        if (!text.startsWith(visible) || visible.length < shown) throw new Error(`Invalid prefix in ${selector}`);
        if (lastFrame) result.maxFrameMs = Math.max(result.maxFrameMs, now - lastFrame);
        lastFrame = now;
        // Track the inner thinking scroll and the painted prose position (including its transform).
        const rect = body.getBoundingClientRect();
        result.inputDrift = Math.max(result.inputDrift, Math.abs(input.getBoundingClientRect().top - inputTop));
        const position = thinking ? body.parentElement!.scrollTop : -rect.top;
        if (lastPosition !== undefined && position - lastPosition > 0.1) {
          result.movingFrames++;
          result.maxMovePx = Math.max(result.maxMovePx, position - lastPosition);
        }
        lastPosition = position;
        if (ready) result.readyFrames++;
        if (visible.length === shown) {
          if (ready) {
            result.idleFrames++;
            result.maxIdleFrames = Math.max(result.maxIdleFrames, ++idle);
          } else {
            idle = 0;
          }
          continue;
        }
        const nextHeight = rect.height;
        if (height && nextHeight > height) {
          const line = parseFloat(getComputedStyle(body.querySelector("p") ?? body).lineHeight);
          result.maxLines = Math.max(result.maxLines, Math.round((nextHeight - height) / line));
          result.wraps++;
        }
        idle = 0;
        result.updates++;
        result.maxStep = Math.max(result.maxStep, visible.length - shown);
        if (lastUpdate) result.maxGapMs = Math.max(result.maxGapMs, now - lastUpdate);
        lastUpdate = now;
        height = nextHeight;
        shown = visible.length;
      }
      return result;
    };
    const thinking = await measure(true);
    const answer = await measure(false);
    emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
    return { thinking, answer };
  }, text);

  const details = JSON.stringify(metrics);
  await test.info().attach("stream-frame-metrics", { body: details, contentType: "application/json" });
  for (const result of Object.values(metrics)) {
    expect(result.updates, details).toBeGreaterThan(40);
    expect(result.wraps, details).toBeGreaterThan(12);
    expect(result.movingFrames, details).toBeGreaterThan(result.wraps);
    expect(result.inputDrift, details).toBeLessThanOrEqual(0.1);
    expect(result.maxLines, details).toBe(1);
    expect(result.maxStep, details).toBeLessThanOrEqual(48);
    // Consecutive slow host frames can span one gap. Bound both isolated stalls and
    // repeated skipped frames while text is ready, retaining wall-clock gaps in the report.
    expect(result.maxIdleFrames, details).toBeLessThanOrEqual(2);
    expect(result.idleFrames * 3, details).toBeLessThan(result.readyFrames);
  }
  await expect(page.locator("[data-turn-id]").last()).toContainText(text);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

for (const palettePreset of ["aurora", "dusk"]) {
  test(`${palettePreset} keeps its visible prefix while Markdown loads and flushes on message end`, async ({ page }) => {
    await page.addInitScript((palettePreset) => {
      localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset }));
    }, palettePreset);
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { resume = resolve; });
    await page.route("**/MarkdownRendererImpl.tsx*", async (route) => {
      await ready;
      await route.continue();
    });
    await page.goto("/?scenario=session&theme=dark", { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-markdown-pending]").first()).toBeAttached();
    const stream = await startFastStream(page);
    const text = "首次加载时保持已显示的文字。".repeat(16);
    const answer = page.locator("[data-stream-answer] .prose-dsh");
    let prefix: string;
    try {
      prefix = await stream.evaluate(async (emit, delta) => {
        emit({ type: "textDelta", contentIndex: 0, delta });
        for (let frame = 0; frame < 10; frame++) {
          await new Promise<void>((done) => requestAnimationFrame(() => done()));
          const visible = document.querySelector("[data-stream-answer] [data-markdown-pending]")?.textContent;
          if (visible) return visible;
        }
        return "";
      }, text);
      await expect(answer).toHaveAttribute("data-markdown-pending", "true");
      expect(prefix.length).toBeGreaterThan(0);
      expect(prefix.length).toBeLessThan(text.length);
    } finally {
      resume();
    }
    await expect(answer).toHaveAttribute("data-streaming", "true");
    expect((await answer.textContent())!.startsWith(prefix)).toBe(true);
    await stream.evaluate((emit) => {
      emit({ type: "textDelta", contentIndex: 0, delta: "最后一包😀" });
      emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
    });
    await expect(page.locator("[data-turn-id]").last().locator(".prose-dsh")).toHaveText(text + "最后一包😀");
  });
}

test("small and large prose packets are complete in their first updated frame", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  const stream = await startFastStream(page);
  const prefix = "已经显示的正文。";
  await stream.evaluate((emit, delta) => emit({ type: "textDelta", contentIndex: 1, delta }), prefix);
  await expect(page.locator('[data-stream-answer="1"] .prose-dsh p')).toHaveText(prefix);

  let expected = prefix;
  for (const suffix of ["立即显示".repeat(8), "整批正文".repeat(500)]) {
    const visible = await stream.evaluate(async (emit, delta) => {
      const readText = () => document.querySelector('[data-stream-answer="1"] .prose-dsh')?.textContent;
      const before = readText();
      emit({ type: "textDelta", contentIndex: 1, delta });
      for (let frame = 0; frame < 10; frame++) {
        await new Promise<void>((done) => requestAnimationFrame(() => done()));
        const text = readText();
        if (text !== before) return text;
      }
      return before;
    }, suffix);
    expected += suffix;
    expect(visible).toBe(expected);
  }
});

test("a tool part shows the complete preceding prose in the same frame", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const prefix = "工具调用前随模型输出的正文。";
  await stream.evaluate((emit, delta) => emit({ type: "textDelta", contentIndex: 1, delta }), prefix);
  await expect(page.locator('[data-stream-answer="1"] .prose-dsh p')).toHaveText(prefix);

  const tail = "最后一段说明。".repeat(40);
  const visible = await stream.evaluate(async (emit, delta) => {
    emit({ type: "textDelta", contentIndex: 1, delta });
    emit({ type: "toolCallStart", contentIndex: 2, toolCallId: "after-prose", toolName: "write" });
    for (let frame = 0; frame < 10; frame++) {
      await new Promise<void>((done) => requestAnimationFrame(() => done()));
      if (document.querySelector("[data-stream-turn] .pragent-tool-row")) {
        return document.querySelector('[data-stream-answer="1"] .prose-dsh')?.textContent;
      }
    }
    throw new Error("The streaming tool row did not appear");
  }, tail);
  expect(visible).toBe(prefix + tail);
  await expect(page.locator("[data-stream-turn] .pragent-tool-row")).toBeVisible();
});

test("long streaming Markdown preserves the first paragraph and flushes a throttled code fence", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const live = page.locator("[data-stream-answer] .prose-dsh");
  const intro = "段落".repeat(160);
  const push = (delta: string) => stream.evaluate((emit, delta) => {
    emit({ type: "textDelta", contentIndex: 0, delta });
  }, delta);
  await push(`${intro}\n\n第二段`);
  await expect(live.locator("p").last()).toHaveText("第二段");
  const second = await live.locator("p").last().elementHandle();
  const code = "const example = 123;\n".repeat(250);
  await push(`继续。\n\n\`\`\`js\n${code}临时结尾`);
  await expect(live).toContainText("临时结尾");
  expect(await second.evaluate((node) => [node.isConnected, node.textContent])).toEqual([true, "第二段继续。"]);
  await stream.evaluate((emit) => {
    emit({ type: "textDelta", contentIndex: 0, delta: "😀\n```\n\n完整结尾" });
    emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
  });
  const final = page.locator("[data-turn-id]").last().locator(".prose-dsh");
  await expect(final.locator("p")).toHaveText([intro, "第二段继续。", "完整结尾"]);
  await expect(final).toContainText("临时结尾😀");
});

test("streaming prose shows new text while the Markdown worker is waiting", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const live = page.locator("[data-stream-answer] .prose-dsh");
  const push = (delta: string) => stream.evaluate((emit, delta) => {
    emit({ type: "textDelta", contentIndex: 0, delta });
  }, delta);
  const prefix = "已经排版的正文。".repeat(510);
  await push(prefix);
  await expect(live.locator("p")).toHaveText(prefix);
  const workerGate = await page.evaluateHandle(() => {
    const send = Worker.prototype.postMessage;
    let pending: (() => void) | undefined;
    Worker.prototype.postMessage = function (message) {
      if (message.kind === "markdown" && message.input.streaming) {
        pending = () => send.call(this, message);
        return;
      }
      return send.call(this, message);
    };
    return {
      waiting: () => pending !== undefined,
      release: () => {
        Worker.prototype.postMessage = send;
        pending?.();
      },
    };
  });
  const suffix = "新的正文已经收到。";
  try {
    await push(suffix);
    await expect.poll(() => workerGate.evaluate((gate) => gate.waiting())).toBe(true);
    await expect(live).toContainText(suffix, { timeout: 2000 });
    await expect(live.locator("p")).toHaveText(prefix);
  } finally {
    await workerGate.evaluate((gate) => gate.release());
  }
  await expect(live.locator("p")).toHaveText(prefix + suffix);
  await expect(live.locator("[data-markdown-pending]")).toHaveCount(0);
});

test("streamed Markdown row patches preserve the reading position, committed DOM and final text", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const live = page.locator("[data-stream-answer] .prose-dsh");
  const rows = live.locator("tbody tr");
  const push = (delta: string) => stream.evaluate((emit, delta) => {
    emit({ type: "textDelta", contentIndex: 0, delta });
  }, delta);
  const metrics = await page.evaluateHandle(async () => {
    const { observeContentPerformance } = await import("/src/lib/content/performance.ts");
    const samples: Record<string, number[]> = {};
    const stop = observeContentPerformance((phase: string, time: number) => (samples[phase] ??= []).push(time));
    return { samples, stop };
  });
  await push("| 序号 | 内容 |\n| --- | --- |\n" + Array.from({ length: 90 }, (_, i) => `| ${i} | 第 ${i} 行 |\n`).join(""));
  await expect(rows).toHaveCount(90);
  await expect(rows.last()).toContainText("第 89 行");
  const first = await rows.first().elementHandle();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  await rows.nth(85).hover();
  await page.mouse.wheel(0, -900);
  await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(600);
  const before = await scrollMetrics(page);
  await push("| 90 | 后续");
  await expect(rows.last()).toContainText("后续");
  await push("内容 |\n| 91 | 已完成 |\n");
  await expect(rows).toHaveCount(92);
  await expect(rows.last()).toContainText("已完成");
  expect(await first.evaluate((row) => row.isConnected)).toBe(true);
  expect(Math.abs((await scrollMetrics(page)).scrollTop - before.scrollTop)).toBeLessThanOrEqual(3);
  const data = await metrics.evaluate(({ samples, stop }) => { stop(); return samples; });
  await test.info().attach("content-timing", { body: JSON.stringify(data), contentType: "application/json" });
  expect(data.patch?.length ?? 0).toBeGreaterThan(0);
  expect(data.fallback).toBeUndefined();
  await stream.evaluate((emit) => {
    emit({ type: "textDelta", contentIndex: 0, delta: "\n最后一包😀" });
    emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
  });
  const final = page.locator("[data-turn-id]").last().locator(".prose-dsh");
  await expect(final.locator("tbody tr")).toHaveCount(92);
  await expect(final.locator("tbody tr").nth(90)).toContainText("后续内容");
  await expect(final.locator("p")).toHaveText("最后一包😀");
});

test("aurora follows fast Markdown while thinking collapses and preserves settled blocks", async ({ page }) => {
  await open(page, "scenario=long&theme=light");
  const stream = await startFastStream(page);
  await stream.evaluate((emit) => {
    emit({ type: "thinkingDelta", contentIndex: 0, delta: "跟随推理内容自动换行。".repeat(170) });
  });
  const thinking = page.locator('[data-thinking-streaming="true"]');
  await expect.poll(() => thinking.evaluate((el) => el.scrollTop)).toBeGreaterThan(40);

  const paragraph = "### 新的段落\n\n快速输出时逐帧检查自动换行，结束后核对**完整内容**。\n\n- 一个 `示例`\n- 检查段落。\n\n";
  await stream.evaluate(async (emit, text) => {
    for (let i = 0; i < text.length; i += 152) {
      emit({ type: "textDelta", contentIndex: 1, delta: text.slice(i, i + 152) });
      await new Promise((resolve) => setTimeout(resolve, 64));
    }
  }, paragraph.repeat(32) + "正文完成。");
  const live = page.locator("[data-stream-answer] .prose-dsh");
  await expect(live).toContainText("正文完成。");
  await expect(live.locator("h3")).toHaveCount(32);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  const blocks = await live.locator(":scope > *").allTextContents();
  await stream.evaluate((emit) => {
    emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
  });
  await expect(live).toHaveCount(0);
  await expect(page.locator("[data-turn-id]").last().locator(".prose-dsh > *")).toHaveText(blocks);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

test("scrolling up mid-stream is respected, and reaching the bottom re-pins", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await composer(page).fill("再检查一遍");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  await page.waitForTimeout(400);

  const scroller = page.locator("[data-turn-id]").first();
  await scroller.hover();
  await page.mouse.wheel(0, -1500);
  await page.waitForTimeout(1500);
  const before = await scrollMetrics(page);
  expect(before.distanceFromBottom).toBeGreaterThan(200);

  await page.waitForTimeout(1500);
  // Streaming content kept arriving; scrollTop must not jump toward the bottom
  // (allow minor scrollHeight shrink when the thinking preview collapses on messageEnd).
  const after = await scrollMetrics(page);
  expect(after.scrollTop).toBeLessThanOrEqual(before.scrollTop + 4);
  expect(after.distanceFromBottom).toBeGreaterThan(before.distanceFromBottom - 64);

  const scrollBtn = page.getByRole("button", { name: /^(回到底部|Scroll to bottom)$/i });
  await expect(scrollBtn).toBeVisible();
  const btnBox = await scrollBtn.boundingBox();
  const composerBox = await page.locator("[data-composer-input]").boundingBox();
  const composerCardBox = await page.locator(".dsw-shadow-composer").boundingBox();
  expect(btnBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(composerCardBox).not.toBeNull();
  // Button sits right above the composer card (~8px above its top border), not far up in the viewport
  expect(composerBox!.y - (btnBox!.y + btnBox!.height)).toBeLessThanOrEqual(24);
  expect(composerBox!.y - (btnBox!.y + btnBox!.height)).toBeGreaterThanOrEqual(4);
  // And it is horizontally centered over the composer card, not pinned to the right edge.
  expect(
    Math.abs(
      btnBox!.x + btnBox!.width / 2 - (composerCardBox!.x + composerCardBox!.width / 2)
    )
  ).toBeLessThanOrEqual(2);

  await scrollBtn.click();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  await waitForRunsToFinish(page);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

test("wheeling inside the streaming thinking block keeps auto-stick until its scroll reaches the top, then scrolls the chat", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await composer(page).fill("长思考：在思考块内部滚动，随后继续查看旧正文");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  const thinkingGeometry = async () =>
    page.evaluate(() => {
      const inner = document.querySelector<HTMLElement>(".dsh-thinking-scroll");
      const composerBox = document.querySelector("[data-composer-input]")?.closest(".dsw-shadow-composer");
      if (!inner || !composerBox) return { ready: false } as const;
      return {
        ready: true as const,
        innerScrollTop: inner.scrollTop,
        innerOverflow: inner.scrollHeight - inner.clientHeight,
        innerDistanceFromBottom: inner.scrollHeight - inner.scrollTop - inner.clientHeight,
        thinkingBottom: inner.getBoundingClientRect().bottom,
        composerTop: composerBox.getBoundingClientRect().top,
        jumpButton: Boolean(
          document.querySelector('button[aria-label*="底部"], button[aria-label*="bottom" i]')
        ),
      };
    });
  const readyGeometry = async () => {
    const g = await thinkingGeometry();
    if (!g.ready) throw new Error("thinking area or composer not found");
    return g;
  };
  // Inside expect.poll an exception aborts the poll, so report "not yet" as a number instead.
  const innerOverflow = async () => {
    const g = await thinkingGeometry();
    return g.ready ? g.innerOverflow : -1;
  };

  // Wait until the block exceeds its 260px scroll cap, so a wheel tick really scrolls it.
  await expect.poll(innerOverflow, { timeout: 60_000 }).toBeGreaterThan(120);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  // Ensure inner thinking viewport actively tracks the latest streamed output near the bottom.
  await expect
    .poll(async () => (await readyGeometry()).innerDistanceFromBottom, { timeout: 10_000 })
    .toBeLessThan(16);
  const before = await readyGeometry();
  expect(before.jumpButton).toBe(false);
  expect(before.innerScrollTop).toBeGreaterThan(0);

  // A tick consumed by the thinking block only scrolls that block; the chat keeps following.
  const inner = page.locator(".dsh-thinking-scroll");
  await inner.hover();
  await page.mouse.wheel(0, -80);
  await page.waitForTimeout(300);
  const afterInnerWheel = await readyGeometry();
  expect(afterInnerWheel.innerScrollTop).toBeLessThan(before.innerScrollTop);
  expect(afterInnerWheel.jumpButton).toBe(false);
  expect(await distanceFromBottom(page)).toBeLessThan(4);
  expect(afterInnerWheel.thinkingBottom).toBeLessThan(afterInnerWheel.composerTop);

  // Once the nested scroll reaches its top, further wheel ticks chain to the conversation
  // instead of being trapped, releasing auto-stick so older prose can be read.
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, -350);
    await page.waitForTimeout(120);
  }
  await expect.poll(() => distanceFromBottom(page), { timeout: 5_000 }).toBeGreaterThan(200);
  const scrolled = await scrollMetrics(page);
  expect((await readyGeometry()).innerScrollTop).toBe(0);
  await expect(page.getByRole("button", { name: /^(回到底部|Scroll to bottom)$/i })).toBeVisible();

  // More reasoning keeps streaming: the reader's position in older prose must hold.
  await page.waitForTimeout(1500);
  const later = await scrollMetrics(page);
  expect(later.scrollTop).toBeLessThanOrEqual(scrolled.scrollTop + 4);
  expect(later.distanceFromBottom).toBeGreaterThan(scrolled.distanceFromBottom - 64);

  await waitForRunsToFinish(page);
});

test("streaming thinking block shows one header when expanded and collapsed", async ({ page }) => {
  // 两次手动切换都要发生在流式思考期间，避免将自然结束后的标题当作漏渲染。
  await open(page, "scenario=session&theme=light&speed=slow");
  await composer(page).fill("长思考：确认思考块标题只显示一次");
  await composer(page).press("Enter");
  await expect(page.locator(".dsh-thinking-scroll")).toBeVisible();

  const headers = page.locator("button").filter({ hasText: "正在分析请求" });
  await expect(headers).toHaveCount(1);

  // Only the body collapses; the same single header shows the preview.
  await headers.first().click();
  await page.waitForTimeout(400);
  await expect(headers).toHaveCount(1);
  await expect(headers).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".dsh-thinking-scroll")).toHaveCount(0);
  await expect(headers.first()).toContainText("推理");

  // Re-expanding keeps exactly one header at the content position.
  await headers.first().click();
  await page.waitForTimeout(300);
  await expect(headers).toHaveCount(1);
  await expect(headers).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('.dsh-thinking-scroll[data-thinking-streaming="true"]')).toBeVisible();
});

test("completed thinking keeps its heading in place and focused across keyboard toggles", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  const turn = page.locator("[data-turn-id]").last();
  await turn.locator(".pragent-task-toggle").click();
  const heading = turn.getByRole("button", { name: /思考过程/ });
  await heading.hover();
  await heading.focus();
  const initial = await heading.boundingBox();
  const body = turn.locator(".dsh-thinking-scroll");
  await page.keyboard.press("Enter");
  await expect(body).toBeVisible();
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await expect(heading).toBeFocused();
  expect(await heading.boundingBox()).toEqual(initial);
  await page.keyboard.press("Tab");
  await expect(turn.getByRole("button", { name: "复制思考" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(heading).toBeFocused();
  await expect(composer(page)).toHaveAttribute("data-placeholder", /输入内容|Type a message/i);
  await page.keyboard.press("Space");
  await expect(body).toHaveCount(0);
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(heading).toBeFocused();
  expect(await heading.boundingBox()).toEqual(initial);
});

test("a narrow turn receipt scrolls the code but keeps both line numbers and the sign in place", async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 850 });
  await open(page, "scenario=session&theme=dark");
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
  await receipt.getByRole("button", { name: /^src\/lib\/format.ts/ }).click();
  const diff = receipt.locator(".pragent-diff-shell");
  await expect(diff).toBeVisible();
  await diff.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => diff.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  const positions = await diff.evaluate((el) => {
    el.scrollLeft = 0;
    const gutter = el.querySelector('.pragent-diff-row[data-kind="add"] .pragent-diff-gutter')!;
    const columns = () => [...gutter.children, gutter.nextElementSibling!].map((node) => node.getBoundingClientRect().left);
    const before = columns();
    el.scrollLeft = 80;
    return { before, after: columns(), scroll: el.scrollLeft };
  });
  expect(positions.scroll).toBeGreaterThan(0);
  expect(positions.after.slice(0, 3)).toEqual(positions.before.slice(0, 3));
  expect(positions.before[3] - positions.after[3]).toBeCloseTo(positions.scroll, 0);
  expect(await receipt.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});

test.describe("tool and code reading", () => {
  const command = "pnpm exec vitest run tests/format-duration.spec.ts --reporter=verbose";
  const output = ["FAIL  tests/format-duration.spec.ts", "", ...Array.from({ length: 22 }, (_, i) => `  at formatDuration (src/lib/format.ts:${i + 1}:11)`)].join("\n");
  const lines = [
    'const message = "' + "duration".repeat(12) + '";', "", "  // 分钟与秒",
    ...Array.from({ length: 41 }, (_, i) => `formatDuration(${i * 1000});`),
  ];
  const file = "src/" + "features/".repeat(8) + "format.ts";
  // Chromium 的系统剪贴板在 Windows 使用 CRLF；逐字核对所有行，包括空行与缩进。
  const clipboardEol = process.platform === "win32" ? "\r\n" : "\n";

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 920 });
    await open(page, "scenario=session&theme=light");
    await expect(page.locator(".md-code-block")).toBeVisible();
    await page.evaluate(async ({ lines, command, output, file }) => {
      // 热更新后直接 import 无版本参数的路径会读到另一份空 store。
      const url = performance.getEntriesByType("resource").find((r) => new URL(r.name).pathname === "/src/stores/useSessionStore.ts")!.name;
      const { useSessionStore } = await import(url);
      const { current } = useSessionStore.getState();
      const entries = structuredClone(current.linearEntries);
      const message = (id: string) => entries.find((e: { id: string }) => e.id === id).message;
      message("a4").content[0].text = "```typescript\n" + lines.join("\n") + "\n```";
      message("a3").content[0].arguments.command = command;
      const result = message("r3");
      result.isError = true;
      result.details.exitCode = 1;
      result.details.fullOutputPath = "logs/" + "format-tests-".repeat(8) + "output.log";
      result.content[0].text = output;
      message("a2").content[1].arguments.path = file;
      const edit = message("r2").details;
      edit.path = file;
      edit.hunks = [{ oldStart: 9999, oldLines: 805, newStart: 9999, newLines: 805,
        lines: Array.from({ length: 805 }, (_, i) => ({ kind: "context", oldLine: 9999 + i, newLine: 9999 + i, content: `// ${i} ${"x".repeat(90)}` })),
      }];
      useSessionStore.setState({ current: { ...current, linearEntries: entries } });
    }, { lines, command, output, file });
  });

  test("numbered wraps stay out of the gutter and folded code copies without moving controls", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const block = page.locator(".md-code-block");
    const scroll = block.locator(".pragent-code-lines");
    const rows = scroll.locator(".shiki .line");
    await expect(rows).toHaveCount(lines.length);
    const numbers = block.getByRole("button", { name: "行号" });
    if ((await numbers.getAttribute("aria-pressed")) !== "true") await numbers.click();
    expect(await scroll.evaluate((el) => { el.scrollLeft = 120; return el.scrollLeft; })).toBeGreaterThan(0);
    expect(await rows.first().evaluate((row) => getComputedStyle(row, "::before").position)).toBe("sticky");
    await block.getByRole("button", { name: "自动换行" }).click();
    expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const offsets = await rows.first().evaluate((row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0);
      return { first: rects[0].left, min: Math.min(...rects.map((r) => r.left)), wrapped: rects.at(-1)!.top > rects[0].top };
    });
    expect(offsets.wrapped).toBe(true);
    expect(offsets.min).toBeCloseTo(offsets.first, 0);
    expect((await rows.nth(1).boundingBox())!.height).toBe((await rows.nth(2).boundingBox())!.height);
    await block.getByRole("button", { name: "取消换行" }).click();
    await block.getByRole("button", { name: "收起代码" }).click();
    expect(await scroll.evaluate((el) => el.clientHeight < el.scrollHeight)).toBe(true);
    const controls = () => block.locator(".pragent-code-header button").evaluateAll((buttons) => buttons.map((b) => [b.getBoundingClientRect().x, b.clientWidth]));
    const before = await controls();
    await block.getByRole("button", { name: "复制", exact: true }).click();
    await expect(block.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
    expect(await controls()).toEqual(before);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(lines.join(clipboardEol));
    await block.getByRole("button", { name: "展开全部 44 行" }).last().click();
    expect(await scroll.evaluate((el) => el.clientHeight)).toBe(await scroll.evaluate((el) => el.scrollHeight));
  });

  test("long output keeps its actions visible without taking space from the first line", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const turn = page.locator("[data-turn-id]").last();
    await turn.locator(".pragent-task-toggle").click();
    await turn.getByRole("button", { name: /已编辑，/ }).click();
    await turn.getByRole("button", { name: "命令", exact: true }).click();
    const io = turn.locator(".pragent-tool-io").filter({ hasText: "FAIL" });
    const copy = io.getByRole("button", { name: "复制输出" });
    const body = io.locator(".pragent-tool-stream").last();
    await expect(copy).toBeVisible();
    for (const width of [360, 1240]) {
      await page.setViewportSize({ width, height: 920 });
      const metrics = await io.evaluate((el) => {
        const [input, result] = el.querySelectorAll<HTMLElement>(".pragent-tool-stream");
        const bar = el.querySelectorAll(".pragent-tool-actions")[1];
        const rect = (n: Element) => n.getBoundingClientRect();
        result.scrollTop = 0;
        const y = rect(bar).top;
        result.scrollTop = result.scrollHeight;
        return { x: rect(input).left - rect(result).left, above: rect(bar).bottom <= rect(result).top,
          beside: rect(bar).left >= rect(result).right, shift: rect(bar).top - y, scroll: result.scrollTop,
          overflow: [el, input, result].map((n) => n.scrollWidth - n.clientWidth) };
      });
      expect(metrics.x).toBe(0);
      expect(width === 360 ? metrics.above : metrics.beside).toBe(true);
      expect(metrics.scroll).toBeGreaterThan(0);
      expect(metrics.shift).toBe(0);
      expect(metrics.overflow).toEqual([0, 0, 0]);
    }
    await expect(body.getByRole("button", { name: /打开完整日志/ })).toBeVisible();
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(output.replaceAll("\n", clipboardEol));
    await io.getByRole("button", { name: "复制命令" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    await io.getByRole("button", { name: "引用输出到对话" }).click();
    await expect(composer(page)).toContainText("format.ts:22:11");
  });

  test("long paths retain the filename and five-digit diff lines paginate without clipping", async ({ page }) => {
    const turn = page.locator("[data-turn-id]").last();
    await turn.locator(".pragent-task-toggle").click();
    await turn.getByRole("button", { name: /已编辑，/ }).click();
    const path = turn.getByRole("button", { name: file, exact: true });
    await expect(path).toBeVisible();
    const name = path.getByText("format.ts", { exact: true });
    expect(await name.evaluate((el) => el.scrollWidth === el.clientWidth && el.clientWidth > 0)).toBe(true);
    await turn.getByRole("button", { name: "已编辑", exact: true }).click();
    const diff = turn.getByRole("group", { name: "代码差异" });
    const rows = diff.locator(".pragent-diff-row");
    await expect(rows).toHaveCount(400);
    expect(await rows.nth(1).locator(".pragent-diff-gutter span").evaluateAll((cols) => cols.every((c) => c.scrollWidth <= c.clientWidth))).toBe(true);
    await diff.getByRole("button", { name: /再显示 400 行/ }).click();
    await expect(rows).toHaveCount(800);
    await diff.getByRole("button", { name: "展开全部" }).click();
    await expect(rows).toHaveCount(805);
    await expect(rows.last()).toContainText("// 804");
  });

  test("tool details limit large logs, reverse on Enter and open Windows workspace paths", async ({ page }) => {
    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
      const current = structuredClone(useSessionStore.getState().current);
      const result = current.linearEntries.find((entry) => entry.id === "r3").message;
      result.details.fullOutputPath = "e:\\DEMO\\pragent-sample\\src\\lib\\format.ts";
      result.content = [{ type: "text", text: "日志开头" }, { type: "text", text: "x".repeat(100_000) }];
      useSessionStore.setState({ current });
    });
    const turn = page.locator("[data-turn-id]").last();
    await turn.locator(".pragent-task-toggle").click();
    await turn.getByRole("button", { name: /已编辑，/ }).click();
    const toggle = turn.getByRole("button", { name: "命令", exact: true });
    const output = turn.locator(".pragent-tool-stream pre").filter({ hasText: "日志开头" });
    await expect(output).toHaveCount(0);
    await toggle.press("Enter");
    await expect(output).toBeVisible();
    expect(await output.evaluate((node) => node.textContent?.length)).toBe(50_000);
    await toggle.press("Enter");
    await expect(toggle).toBeFocused();
    await toggle.press("Enter");
    await expect(output).toHaveCount(1);
    await turn.getByRole("button", { name: /打开完整日志/ }).click();
    await expect(page.getByTestId("files-preview-pane")).toContainText("formatDuration");
  });
});

test("long sessions render a window, not every entry", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  // 160 turns × 4 entries = 640 entries, above the 300-entry window.
  await expect(page.locator('[data-turn-id="lu159"]').first()).toBeAttached();
  await expect(page.locator('[data-turn-id="lu0"]')).toHaveCount(0);
});

test("aurora switches to a long session with the newest turns first and keeps the same visible tail", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  const sidebar = page.locator("aside").first();
  const turns = page.locator("[data-turn-id]");
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(turns).toHaveCount(1);
  await expect(turns).toContainText("重构侧边栏分组");

  // Track each commit and check the actual tail position on the following animation frame.
  const landing = await page.evaluateHandle(() => {
    const chat = document.querySelector<HTMLElement>(".pragent-chat-scroll")!;
    const snapshot = { counts: [] as number[], visible: [] as number[], maxGap: 0, stale: false, tail: null as Element | null };
    const observer = new MutationObserver(() => {
      const tail = chat.querySelector('[data-turn-id="lu159"]');
      if (!tail) return;
      snapshot.tail ??= tail;
      const count = chat.querySelectorAll("[data-turn-id]").length;
      if (snapshot.counts.at(-1) === count) return;
      snapshot.counts.push(count);
      snapshot.stale ||= Boolean(chat.querySelector('[data-turn-id="mock-other-2-user"]'));
      requestAnimationFrame(() => {
        const box = chat.getBoundingClientRect();
        const rect = tail.getBoundingClientRect();
        if (rect.top < box.bottom && rect.bottom > box.top) {
          snapshot.visible.push(chat.querySelectorAll("[data-turn-id]").length);
        }
        snapshot.maxGap = Math.max(snapshot.maxGap, Math.abs(chat.scrollHeight - chat.scrollTop - chat.clientHeight));
      });
      if (count >= 75) observer.disconnect();
    });
    observer.observe(chat.querySelector("[data-chat-content]")!, { childList: true });
    return snapshot;
  });
  await sidebar.getByRole("button", { name: /长会话压力测试/ }).first().click();
  await expect(turns).toHaveCount(75, { timeout: 15_000 });
  await expect.poll(() => landing.evaluate(({ visible }) => visible.at(-1))).toBe(75);
  const result = await landing.evaluate(({ counts, visible, maxGap, stale, tail }) => ({
    counts, visible, maxGap, stale, sameTail: tail === document.querySelector('[data-turn-id="lu159"]'),
  }));
  await landing.dispose();
  expect(result).toMatchObject({ counts: [12, 24, 36, 48, 60, 72, 75], stale: false, sameTail: true });
  expect(result.visible).toEqual(result.counts);
  expect(result.maxGap).toBeLessThan(4);
  await expect(turns.first()).toHaveAttribute("data-turn-id", "lu85");
  await expect(turns.last()).toBeInViewport();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);

  await page.getByRole("button", { name: "跳转到第 101 轮" }).click();
  await expect(page.locator('[data-turn-id="lu100"]')).toBeInViewport();
  await page.getByRole("button", { name: "回到底部" }).click();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

test("one Enter burst submits exactly once", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await composer(page).fill("只发一次");
  // Two keydowns in the same task, before React can clear the draft or flip to "running".
  await composer(page).evaluate((ta) => {
    for (let i = 0; i < 2; i++) {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }
  });
  await waitForRunsToFinish(page);
  expect(await callCount(page, "agent_prompt")).toBe(1);
});

test("desktop approval shows the target and text and only allows one action", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面输入审批");
  await composer(page).press("Enter");
  await expect(page.getByText("测试窗口 — fixture.exe (PID 123)", { exact: true })).toBeVisible();
  await expect(page.getByText("保存到草稿", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "本次运行允许相同操作" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "拒绝", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "本次允许", exact: true }).click();
  await waitForRunsToFinish(page);
  expect(await callCount(page, "agent_resolve_tool_approval")).toBe(1);
});

const desktopApprovalCard = (page: Page) => page.locator('[data-task-reminder*="approval"]');

async function previewGeometry(card: Locator) {
  return card.evaluate((el) => {
    const figure = el.querySelector("figure");
    const image = figure?.querySelector("img");
    const wrap = image?.parentElement;
    const crosshair = figure?.querySelector<SVGElement>("svg[style]");
    if (!figure || !image || !wrap || !crosshair) throw new Error("desktop preview is not rendered");
    const wrapRect = wrap.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    const crossRect = crosshair.getBoundingClientRect();
    return {
      left: parseFloat(crosshair.style.left),
      top: parseFloat(crosshair.style.top),
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      wrapWidth: wrapRect.width,
      wrapHeight: wrapRect.height,
      imageWidth: imageRect.width,
      imageHeight: imageRect.height,
      centerX: crossRect.left + crossRect.width / 2 - wrapRect.left,
      centerY: crossRect.top + crossRect.height / 2 - wrapRect.top,
    };
  });
}

async function zoomGeometry(dialog: Locator) {
  return dialog.evaluate((el) => {
    const image = el.querySelector("img");
    const wrap = image?.parentElement;
    const crosshair = wrap?.querySelector<SVGElement>("svg[style]");
    if (!image || !wrap || !crosshair) throw new Error("zoom preview is not rendered");
    const wrapRect = wrap.getBoundingClientRect();
    const crossRect = crosshair.getBoundingClientRect();
    return {
      left: parseFloat(crosshair.style.left),
      top: parseFloat(crosshair.style.top),
      wrapWidth: wrapRect.width,
      wrapHeight: wrapRect.height,
      centerX: crossRect.left + crossRect.width / 2 - wrapRect.left,
      centerY: crossRect.top + crossRect.height / 2 - wrapRect.top,
    };
  });
}

async function expandDesktopProcess(page: Page) {
  const turn = page.locator("[data-turn-id]").last();
  const taskToggle = turn.locator(".pragent-task-toggle").first();
  if ((await taskToggle.count()) > 0 && (await taskToggle.getAttribute("aria-expanded")) !== "true") {
    await taskToggle.click();
  }
  await expect(turn.locator(".pragent-process-toggle").last()).toBeVisible();
  for (let guard = 0; guard < 10; guard++) {
    const collapsed = turn.locator('.pragent-process-toggle[aria-expanded="false"]').first();
    if ((await collapsed.count()) === 0) break;
    await collapsed.click();
  }
  return turn;
}

async function expandDesktopToolRow(turn: Locator, summary: string) {
  const button = turn.locator(`button[aria-label="桌面操作"][aria-description^="${summary}"]`).first();
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
}

test("explicit approval requests cover each desktop tool separately and preview click and scroll pixels", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面点击审批");
  await composer(page).press("Enter");

  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });

  await expect(card).toContainText("列出可见窗口");
  await expect(approve).toBeEnabled();
  await expect(page.getByRole("button", { name: "本次运行允许相同操作" })).toHaveCount(0);
  await approve.click();

  await expect(card).toContainText("截取窗口画面");
  await expect(card.getByText("测试窗口 — fixture.exe (PID 123)", { exact: true })).toBeVisible();
  await expect(approve).toBeEnabled();
  await approve.click();

  await expect(card).toContainText("点击 (16, 12)");
  await expect(card).toContainText("上次截图 · 80 × 48 像素");
  await expect(card.getByRole("button", { name: "放大查看落点" })).toBeEnabled();
  await expect(approve).toBeEnabled();
  const clickShot = await previewGeometry(card);
  expect(clickShot.naturalWidth).toBe(80);
  expect(clickShot.naturalHeight).toBe(48);
  expect(clickShot.imageWidth).toBeCloseTo(clickShot.wrapWidth, 0);
  expect(clickShot.left).toBeCloseTo(((16 + 0.5) / 80) * 100, 3);
  expect(clickShot.top).toBeCloseTo(((12 + 0.5) / 48) * 100, 3);
  expect(clickShot.centerX).toBeCloseTo((clickShot.left / 100) * clickShot.wrapWidth, 1);
  expect(clickShot.centerY).toBeCloseTo((clickShot.top / 100) * clickShot.wrapHeight, 1);

  await card.getByRole("button", { name: "放大查看落点" }).click();
  const zoom = page.getByRole("dialog", { name: "预览图片" });
  await expect(zoom).toBeVisible();
  await expect(zoom.getByRole("img", { name: "点击 (16, 12)" })).toBeVisible();
  const zoomHit = await zoom.evaluate((el) => {
    const image = el.querySelector("img")!;
    const toolbar = el.querySelector<HTMLElement>("[data-image-preview-controls]")!;
    const crosshair = image.parentElement?.querySelector<SVGElement>("svg[style]")!;
    const imageRect = image.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    const crossRect = crosshair.getBoundingClientRect();
    const hit = document.elementFromPoint(
      crossRect.left + crossRect.width / 2,
      crossRect.top + crossRect.height / 2
    );
    const overlaps = (a: DOMRect, b: DOMRect) =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    return {
      toolbarVisible: toolbarRect.width > 0 && toolbarRect.height > 0,
      overlapsImage: overlaps(toolbarRect, imageRect),
      overlapsCrosshair: overlaps(toolbarRect, crossRect),
      toolbarBelowImage: toolbarRect.top >= imageRect.bottom,
      centerHitsImage: hit === image || Boolean(hit?.closest("img")),
      centerHitsToolbar: Boolean(hit && toolbar.contains(hit)),
    };
  });
  expect(zoomHit.toolbarVisible).toBe(true);
  expect(zoomHit.overlapsImage).toBe(false);
  expect(zoomHit.overlapsCrosshair).toBe(false);
  expect(zoomHit.toolbarBelowImage).toBe(true);
  expect(zoomHit.centerHitsImage).toBe(true);
  expect(zoomHit.centerHitsToolbar).toBe(false);
  const zoomShot = await zoomGeometry(zoom);
  expect(zoomShot.left).toBeCloseTo(clickShot.left, 3);
  expect(zoomShot.top).toBeCloseTo(clickShot.top, 3);
  expect(zoomShot.centerX).toBeCloseTo((zoomShot.left / 100) * zoomShot.wrapWidth, 1);
  expect(zoomShot.centerY).toBeCloseTo((zoomShot.top / 100) * zoomShot.wrapHeight, 1);
  await page.keyboard.press("Escape");
  await expect(zoom).toBeHidden();

  await card.getByRole("textbox").focus();
  await page.keyboard.press("Control+Enter");
  await expect(card).toContainText("在 (60, 36) 向下滚动 3 格");
  await expect.poll(() => callCount(page, "agent_resolve_tool_approval")).toBe(3);
  await expect(card).toContainText("上次截图 · 80 × 48 像素");
  await expect(card.getByRole("button", { name: "放大查看落点" })).toBeEnabled();
  await expect(approve).toBeEnabled();
  const scrollShot = await previewGeometry(card);
  expect(scrollShot.left).toBeCloseTo(((60 + 0.5) / 80) * 100, 3);
  expect(scrollShot.top).toBeCloseTo(((36 + 0.5) / 48) * 100, 3);
  expect(scrollShot.centerX).toBeCloseTo((scrollShot.left / 100) * scrollShot.wrapWidth, 1);
  expect(scrollShot.centerY).toBeCloseTo((scrollShot.top / 100) * scrollShot.wrapHeight, 1);
  await approve.click();

  await waitForRunsToFinish(page);
  expect(await callCount(page, "agent_resolve_tool_approval")).toBe(4);
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toBeVisible();
  const decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions.map((decision) => decision.approved)).toEqual([true, true, true, true]);
  expect(decisions[0].observationId).toBeUndefined();
  expect(decisions[1].observationId).toBeUndefined();
  expect(decisions[2].observationId).toBeTruthy();
  expect(decisions[3].observationId).toBe(decisions[2].observationId);

  const turn = await expandDesktopProcess(page);
  await expandDesktopToolRow(turn, "列出可见窗口");
  await expandDesktopToolRow(turn, "截取窗口画面");
  await expandDesktopToolRow(turn, "点击 (16, 12)");
  await expandDesktopToolRow(turn, "在 (60, 36) 向下滚动 3 格");
  await expect(turn.getByText("找到 2 个可见窗口", { exact: true })).toBeVisible();
  await expect(turn.getByText("80 × 48 px", { exact: true })).toBeVisible();
  await expect(turn.getByRole("img", { name: "computer_observe" })).toBeVisible();
  await expect(turn.getByText("已发送，待核实", { exact: true })).toHaveCount(2);
  await expect(turn.getByText("后台请求已发送。应用可能忽略输入，请重新截图或读取控件确认结果。", { exact: true })).toHaveCount(2);
});

test("desktop point approval blocks its button and Ctrl+Enter when the screenshot cannot be trusted", async ({ page }) => {
  const cases = [
    ["测试桌面截图无图", "当前会话中没有匹配的截图，无法确认落点。"],
    ["测试桌面截图加载失败", "截图加载失败或尺寸不符，无法确认落点。"],
    ["测试桌面截图尺寸不符", "截图加载失败或尺寸不符，无法确认落点。"],
    ["测试桌面截图标识错误", "当前会话中没有匹配的截图，无法确认落点。"],
  ] as const;
  for (const [prompt, alert] of cases) {
    await open(page, "scenario=session&theme=dark&toolApproval");
    await composer(page).fill(prompt);
    await composer(page).press("Enter");
    const card = desktopApprovalCard(page);
    const approve = card.getByRole("button", { name: "本次允许", exact: true });
    await expect(card).toContainText("列出可见窗口");
    await approve.click();
    await expect(card).toContainText(/截取窗口画面|点击 \(16, 12\)/);
    if ((await card.textContent())?.includes("截取窗口画面")) await approve.click();
    await expect(card).toContainText("点击 (16, 12)");
    await expect(card.getByRole("alert")).toHaveText(alert);
    await expect(approve).toBeDisabled();
    await expect(card.getByRole("button", { name: "拒绝并要求重新截图" })).toBeVisible();
    await expect(card.getByText("Ctrl+Enter 允许一次")).toHaveCount(0);
    await card.getByRole("textbox").focus();
    const resolvedBefore = await callCount(page, "agent_resolve_tool_approval");
    const decisionsBefore = ((await probe(page)).approvalDecisions ?? []).length;
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(150);
    expect(await callCount(page, "agent_resolve_tool_approval"), prompt).toBe(resolvedBefore);
    expect(((await probe(page)).approvalDecisions ?? []).length, prompt).toBe(decisionsBefore);
    await expect(card, prompt).toBeVisible();
  }
});

test("switching desktop approvals does not reuse the previous screenshot or marker", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面切换审批");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("截取窗口画面");
  await approve.click();

  await expect(card).toContainText("点击 (16, 12)");
  await expect(card).toContainText("上次截图 · 80 × 48 像素");
  await expect(card.getByRole("button", { name: "放大查看落点" })).toBeEnabled();
  await expect(approve).toBeEnabled();
  const first = await previewGeometry(card);
  expect(first.naturalWidth).toBe(80);
  expect(first.left).toBeCloseTo(((16 + 0.5) / 80) * 100, 3);
  const firstSrc = await card.locator("figure img").getAttribute("src");
  await approve.click();

  await expect(card).toContainText("截取窗口画面");
  await approve.click();

  await expect(card).toContainText("点击 (20, 10)");
  await expect(card).toContainText("上次截图 · 48 × 64 像素");
  await expect(card.getByRole("button", { name: "放大查看落点" })).toBeEnabled();
  await expect(approve).toBeEnabled();
  const second = await previewGeometry(card);
  expect(second.naturalWidth).toBe(48);
  expect(second.naturalHeight).toBe(64);
  expect(second.left).toBeCloseTo(((20 + 0.5) / 48) * 100, 3);
  expect(second.top).toBeCloseTo(((10 + 0.5) / 64) * 100, 3);
  expect(second.centerX).toBeCloseTo((second.left / 100) * second.wrapWidth, 1);
  expect(second.centerY).toBeCloseTo((second.top / 100) * second.wrapHeight, 1);
  expect(await card.locator("figure img").getAttribute("src")).not.toBe(firstSrc);
  await approve.click();

  await waitForRunsToFinish(page);
  expect(await callCount(page, "agent_resolve_tool_approval")).toBe(5);
  const decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions[2].observationId).toBeTruthy();
  expect(decisions[4].observationId).toBeTruthy();
  expect(decisions[4].observationId).not.toBe(decisions[2].observationId);
});

test("deny and request new screenshot sends feedback only and does not retry the tool", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面点击审批");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("截取窗口画面");
  await approve.click();
  await expect(card).toContainText("点击 (16, 12)");
  await expect(card.getByRole("button", { name: "放大查看落点" })).toBeEnabled();
  await expect(approve).toBeEnabled();

  const reason = "界面已经变化，请重新截图";
  await card.getByRole("textbox").fill(reason);
  await card.getByRole("button", { name: "拒绝并要求重新截图" }).click();
  await waitForRunsToFinish(page);

  expect(await callCount(page, "agent_resolve_tool_approval")).toBe(3);
  expect(await callCount(page, "agent_prompt")).toBe(1);
  const decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions).toHaveLength(3);
  expect(decisions[2].approved).toBe(false);
  expect(decisions[2].observationId).toBeUndefined();
  expect(decisions[2].feedback).toBe(
    "请先重新申请截取目标窗口，根据新截图重新定位后再申请操作。\n" + reason
  );
  await expect(desktopApprovalCard(page)).toHaveCount(0);
  await expect(page.getByText("桌面操作已停止。", { exact: true })).toBeVisible();

  const turn = await expandDesktopProcess(page);
  await expandDesktopToolRow(turn, "点击 (16, 12)");
  await expect(turn.getByText("已拒绝", { exact: true })).toBeVisible();
  await expect(turn.getByText("你已拒绝，本次操作未执行。", { exact: true })).toBeVisible();
  await turn.getByText("原始结果", { exact: true }).click();
  await expect(turn.getByText(/界面已经变化，请重新截图/)).toBeVisible();
});

test("desktop drag approval shows both endpoints, path and keyboard zoom, and approves with the bound screenshot", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面拖放审批");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("截取窗口画面");
  await approve.click();

  await expect(card).toContainText("拖放 (16, 12) → (79, 2)");
  await expect(card).toContainText("上次截图 · 80 × 48 像素");
  await expect(card).toContainText("起点 1 (16, 12) → 终点 2 (79, 2)");
  await expect(card).toContainText("拖放只会作用于目标窗口内从起点到终点的路径。这不是实时画面；若界面已变化，请拒绝并要求重新截图。");
  await expect(approve).toBeEnabled();
  const drag = await card.evaluate((el) => {
    const wrap = el.querySelector("figure img")?.parentElement;
    const overlay = wrap?.querySelector<HTMLElement>('[data-drag-overlay="true"]');
    const start = overlay?.querySelector<SVGElement>('[data-drag-point="start"]');
    const end = overlay?.querySelector<SVGElement>('[data-drag-point="end"]');
    const path = overlay?.querySelector<SVGElement>('[data-drag-path="true"]');
    if (!wrap || !overlay || !start || !end || !path) throw new Error("drag overlay is not rendered");
    const wrapRect = wrap.getBoundingClientRect();
    const center = (rect: DOMRect) => ({ x: rect.left + rect.width / 2 - wrapRect.left, y: rect.top + rect.height / 2 - wrapRect.top });
    const overlayRect = overlay.getBoundingClientRect();
    return {
      startLeft: parseFloat(start.style.left), startTop: parseFloat(start.style.top),
      endLeft: parseFloat(end.style.left), endTop: parseFloat(end.style.top),
      startCenter: center(start.getBoundingClientRect()), endCenter: center(end.getBoundingClientRect()),
      pathX1: path.getAttribute("x1"), pathY1: path.getAttribute("y1"),
      pathX2: path.getAttribute("x2"), pathY2: path.getAttribute("y2"),
      wrapWidth: wrapRect.width, wrapHeight: wrapRect.height,
      overlayRect: { left: overlayRect.left, right: overlayRect.right, top: overlayRect.top, bottom: overlayRect.bottom },
      badges: [...overlay.querySelectorAll("[data-drag-badge]")].map((badge) => {
        const rect = badge.getBoundingClientRect();
        return { text: badge.textContent, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      }),
    };
  });
  expect(drag.startLeft).toBeCloseTo(((16 + 0.5) / 80) * 100, 3);
  expect(drag.startTop).toBeCloseTo(((12 + 0.5) / 48) * 100, 3);
  expect(drag.endLeft).toBeCloseTo(((79 + 0.5) / 80) * 100, 3);
  expect(drag.endTop).toBeCloseTo(((2 + 0.5) / 48) * 100, 3);
  expect(drag.startCenter.x).toBeCloseTo((drag.startLeft / 100) * drag.wrapWidth, 1);
  expect(drag.startCenter.y).toBeCloseTo((drag.startTop / 100) * drag.wrapHeight, 1);
  expect(drag.endCenter.x).toBeCloseTo((drag.endLeft / 100) * drag.wrapWidth, 1);
  expect(drag.endCenter.y).toBeCloseTo((drag.endTop / 100) * drag.wrapHeight, 1);
  // CSS 会缩短小数，SVG 属性保留原值。检查单位和位置，不比较序列化格式。
  for (const [path, point] of [
    [drag.pathX1, drag.startLeft], [drag.pathY1, drag.startTop],
    [drag.pathX2, drag.endLeft], [drag.pathY2, drag.endTop],
  ] as const) {
    expect(path).toMatch(/^\d+(?:\.\d+)?%$/);
    expect(parseFloat(path!)).toBeCloseTo(point, 3);
  }
  expect(drag.badges.map((badge) => badge.text)).toEqual(["1", "2"]);
  for (const badge of drag.badges) {
    expect(badge.left).toBeGreaterThanOrEqual(drag.overlayRect.left - 0.5);
    expect(badge.right).toBeLessThanOrEqual(drag.overlayRect.right + 0.5);
    expect(badge.top).toBeGreaterThanOrEqual(drag.overlayRect.top - 0.5);
    expect(badge.bottom).toBeLessThanOrEqual(drag.overlayRect.bottom + 0.5);
  }

  await card.getByRole("button", { name: "放大查看落点" }).focus();
  await page.keyboard.press("Enter");
  const zoom = page.getByRole("dialog", { name: "预览图片" });
  await expect(zoom).toBeVisible();
  await expect(zoom.getByRole("img", { name: "拖放 (16, 12) → (79, 2)" })).toBeVisible();
  await expect(zoom.locator('[data-drag-overlay="true"]')).toBeVisible();
  await expect(zoom.locator('[data-drag-point="start"]')).toHaveCount(1);
  await expect(zoom.locator('[data-drag-point="end"]')).toHaveCount(1);
  await expect(zoom.locator('[data-drag-path="true"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(zoom).toBeHidden();
  await approve.click();
  await waitForRunsToFinish(page);

  const decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions.map((decision) => decision.approved)).toEqual([true, true, true]);
  expect(decisions[0].observationId).toBeUndefined();
  expect(decisions[1].observationId).toBeUndefined();
  expect(decisions[2].observationId).toBeTruthy();
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toBeVisible();
  const turn = await expandDesktopProcess(page);
  await expandDesktopToolRow(turn, "拖放 (16, 12) → (79, 2)");
  await expect(turn.getByText("拖放 (16, 12) → (79, 2)", { exact: true }).last()).toBeVisible();
  await expect(turn.getByText("已发送，待核实", { exact: true })).toHaveCount(1);
  await expect(turn.getByText("后台请求已发送。应用可能忽略输入，请重新截图或读取控件确认结果。", { exact: true })).toHaveCount(1);
});

test("desktop drag and key approvals block Ctrl+Enter and the approve button for invalid points, stale images or keys", async ({ page }) => {
  test.setTimeout(60_000);
  const dragCases = [
    ["测试桌面拖放同点", "拖放的起点和终点不能相同。请拒绝并要求重新截图。", true],
    ["测试桌面拖放越界", "落点超出截图范围或坐标无效。请重新截图定位。", true],
    ["测试桌面拖放过期", "当前会话中没有匹配的截图，无法确认落点。", true],
    ["测试桌面拖放无图", "当前会话中没有匹配的截图，无法确认落点。", false],
  ] as const;
  for (const [prompt, alert, hasObserve] of dragCases) {
    await open(page, "scenario=session&theme=dark&toolApproval");
    await composer(page).fill(prompt);
    await composer(page).press("Enter");
    const card = desktopApprovalCard(page);
    const approve = card.getByRole("button", { name: "本次允许", exact: true });
    await expect(card).toContainText("列出可见窗口");
    await approve.click();
    if (hasObserve) {
      await expect(card).toContainText("截取窗口画面");
      await approve.click();
    }
    await expect(card.getByRole("alert")).toHaveText(alert);
    await expect(approve).toBeDisabled();
    await expect(card.getByRole("button", { name: "拒绝并要求重新截图" })).toBeVisible();
    await expect(card.getByText("Ctrl+Enter 允许一次")).toHaveCount(0);
    await card.getByRole("textbox").focus();
    const resolvedBefore = await callCount(page, "agent_resolve_tool_approval");
    const decisionsBefore = ((await probe(page)).approvalDecisions ?? []).length;
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(150);
    expect(await callCount(page, "agent_resolve_tool_approval"), prompt).toBe(resolvedBefore);
    expect(((await probe(page)).approvalDecisions ?? []).length, prompt).toBe(decisionsBefore);
    await expect(card, prompt).toBeVisible();
  }

  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面按键无效");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("发送按键 …");
  await expect(card.getByRole("alert")).toHaveText("仅支持回车、Tab、Esc、退格、删除、单个方向键，或 Ctrl+A / Ctrl+Z（仅原生普通文本编辑控件）。");
  await expect(approve).toBeDisabled();
  await expect(card.getByText("Ctrl+Enter 允许一次")).toHaveCount(0);
  await card.getByRole("textbox").focus();
  const resolvedBefore = await callCount(page, "agent_resolve_tool_approval");
  await page.keyboard.press("Control+Enter");
  await page.waitForTimeout(150);
  expect(await callCount(page, "agent_resolve_tool_approval")).toBe(resolvedBefore);
  await expect(card).toBeVisible();
});

test("ctrl+a and ctrl+z approvals are explicit and desktop read changes show neutral hints", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面按键审批");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  const notice = "Ctrl+A / Ctrl+Z 会发送给目标窗口绑定的原生普通文本编辑控件，不是全局快捷键；后台输入发出后无法撤回。";
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("发送按键 Ctrl+A");
  await expect(card).toContainText(notice);
  await expect(approve).toBeEnabled();
  await card.getByRole("textbox").focus();
  await page.keyboard.press("Control+Enter");
  await expect(card).toContainText("发送按键 Ctrl+Z");
  await expect(card).toContainText(notice);
  await expect(approve).toBeEnabled();
  await approve.click();
  await waitForRunsToFinish(page);
  expect((await probe(page)).approvalDecisions?.map((decision) => decision.approved)).toEqual([true, true, true]);
  const keyTurn = await expandDesktopProcess(page);
  await expandDesktopToolRow(keyTurn, "发送按键 Ctrl+A");
  await expandDesktopToolRow(keyTurn, "发送按键 Ctrl+Z");
  await expect(keyTurn.getByText("发送按键 Ctrl+A", { exact: true }).last()).toBeVisible();
  await expect(keyTurn.getByText("发送按键 Ctrl+Z", { exact: true }).last()).toBeVisible();
  await expect(keyTurn.getByText("已发送，待核实", { exact: true })).toHaveCount(2);
  await expect(keyTurn.getByText("后台请求已发送。应用可能忽略输入，请重新截图或读取控件确认结果。", { exact: true })).toHaveCount(2);

  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面变化提示");
  await composer(page).press("Enter");
  const changeCard = desktopApprovalCard(page);
  const changeApprove = changeCard.getByRole("button", { name: "本次允许", exact: true });
  await expect(changeCard).toContainText("列出可见窗口");
  const windowsReminder = await changeCard.getAttribute("data-task-reminder");
  expect(windowsReminder).toBeTruthy();
  await changeApprove.click();
  await expect(changeCard).not.toHaveAttribute("data-task-reminder", windowsReminder!);
  await expect(changeCard).toContainText("截取窗口画面");
  const firstObserveReminder = await changeCard.getAttribute("data-task-reminder");
  expect(firstObserveReminder).toBeTruthy();
  expect(firstObserveReminder).not.toBe(windowsReminder);
  await changeApprove.click();
  await expect(changeCard).not.toHaveAttribute("data-task-reminder", firstObserveReminder!);
  await expect(changeCard).toContainText("截取窗口画面");
  await expect(changeApprove).toBeEnabled();
  await changeApprove.click();
  await waitForRunsToFinish(page);
  const changeTurn = await expandDesktopProcess(page);
  const observeRows = changeTurn.locator('button[aria-label="桌面操作"][aria-description^="截取窗口画面"]');
  for (const row of await observeRows.all()) {
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  }
  await expect(changeTurn.locator('[data-desktop-change="unchanged"]')).toHaveText("与上次同窗读取相比，界面无可见变化。");
  await expect(changeTurn.locator('[data-desktop-change="changed"]')).toHaveText("与上次同窗读取相比，界面已变化；这不代表任务成功。");
});

test("桌面读取优先展示只读语义控件，旧记录回退到节点树", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await composer(page).fill("测试桌面控件表");
  await composer(page).press("Enter");
  const card = desktopApprovalCard(page);
  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await expect(card).toContainText("列出可见窗口");
  await approve.click();
  await expect(card).toContainText("读取窗口控件");
  const firstRead = await card.getAttribute("data-task-reminder");
  await approve.click();
  await expect(card).not.toHaveAttribute("data-task-reminder", firstRead!);
  await expect(card).toContainText("读取窗口控件");
  await approve.click();
  await expect(card).toBeHidden();
  await waitForRunsToFinish(page);
  const turn = await expandDesktopProcess(page);
  const reads = turn.locator('button[aria-label="桌面操作"][aria-description^="读取窗口控件"]');
  await expect(reads).toHaveCount(2);
  for (const read of await reads.all()) {
    if ((await read.getAttribute("aria-expanded")) !== "true") await read.click();
  }
  await expect(turn.getByText("读取了 2 个语义控件 · 仅返回部分结果", { exact: true })).toBeVisible();
  await expect(turn.getByText("读取了 1 个控件", { exact: true })).toBeVisible();
  const rows = turn.locator("ul[tabindex] > li");
  await expect(rows).toContainText(["提交草稿", "受保护的输入框", "旧记录输入框"]);
  await expect(rows.first()).toContainText("button · 不可用 · 0");
  await expect(rows.nth(1)).not.toContainText("密码框名称");
});

test.describe("Windows /computer shortcut", () => {
  // /computer 只在 Windows UA 下可提交；Linux CI 的浏览器用例需显式声明。
  test.use({ userAgent: WINDOWS_UA });

  test("full permission runs a /computer task consecutively without approval and shows real results", async ({ page }) => {
    await open(page, "scenario=session&theme=dark");
    await page.evaluate(() => {
      const holder = window as unknown as { __approvalCardSeen?: boolean };
      holder.__approvalCardSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-task-reminder*="approval"]')) holder.__approvalCardSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    });

    await composer(page).fill("/computer 测试桌面点击审批");
    await composer(page).press("Enter");
    await waitForRunsToFinish(page);

    expect(await page.evaluate(() => Boolean((window as unknown as { __approvalCardSeen?: boolean }).__approvalCardSeen))).toBe(false);
    expect(await callCount(page, "agent_resolve_tool_approval")).toBe(0);
    expect((await probe(page)).approvalDecisions).toBeUndefined();
    await expect(desktopApprovalCard(page)).toHaveCount(0);
    await expect(page.getByText("/computer 测试桌面点击审批", { exact: true })).toBeVisible();
    await expect(page.getByText("桌面操作已完成。", { exact: true })).toBeVisible();

    const turn = await expandDesktopProcess(page);
    await expandDesktopToolRow(turn, "列出可见窗口");
    await expandDesktopToolRow(turn, "截取窗口画面");
    await expandDesktopToolRow(turn, "点击 (16, 12)");
    await expandDesktopToolRow(turn, "在 (60, 36) 向下滚动 3 格");
    await expect(turn.getByText("找到 2 个可见窗口", { exact: true })).toBeVisible();
    await expect(turn.getByText("80 × 48 px", { exact: true })).toBeVisible();
    await expect(turn.getByText("已发送，待核实", { exact: true })).toHaveCount(2);
    await expect(turn.getByText("后台请求已发送。应用可能忽略输入，请重新截图或读取控件确认结果。", { exact: true })).toHaveCount(2);
    await expect(turn.getByText("点击 (16, 12)", { exact: true })).toBeVisible();
    await expect(turn.getByText("在 (60, 36) 向下滚动 3 格", { exact: true })).toBeVisible();
  });
});

test("edits queued text in place and safely restores the original image to the draft", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&toolApproval");
  await expect(page.locator('aside [aria-current="page"]')).toContainText("修复 formatDuration");
  const input = page.locator("[data-composer-input]");
  await input.fill("请执行需要审批的命令");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => callCount(page, "agent_prompt")).toBe(1);
  const approve = page.getByRole("button", { name: "本次允许", exact: true });
  await expect(approve).toBeVisible();

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=", "base64");
  const files = page.locator('input[type="file"][accept*="image/png"]');
  await files.setInputFiles({ name: "queued.png", mimeType: "image/png", buffer: png });
  await expect(page.getByAltText("queued.png", { exact: true })).toBeVisible();
  await input.fill("第一条排队文本");
  await input.press("Alt+Enter");
  await input.fill("第二条排队文本");
  await input.press("Alt+Enter");
  const dock = page.getByTestId("queue-dock");
  const edit = dock.getByRole("button", { name: "编辑排队消息" });
  await expect(dock.locator(".queue-dock-count")).toHaveText("1 / 2");
  await expect(edit).toHaveCount(1);

  await files.setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: png });
  await expect(page.getByAltText("draft.png", { exact: true })).toBeVisible();
  await input.fill("正在写的草稿");
  await edit.click();
  const editor = page.getByRole("textbox", { name: "编辑排队消息" });
  await expect(editor).toHaveValue("第一条排队文本");
  await expect(dock.getByRole("button", { name: "下一条排队消息" })).toBeDisabled();
  await editor.fill("第一条编辑后");
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  const restore = page.getByRole("button", { name: "取消并恢复到输入框" });
  await expect(dock.locator(".queue-item-text")).toHaveText("第一条编辑后");
  await expect(page.getByText("1 张图片", { exact: true })).toBeVisible();
  await expect
    .poll(() => input.evaluate((el) => (el as HTMLElement).innerText))
    .toBe("正在写的草稿");
  await expect(page.getByAltText("draft.png", { exact: true })).toBeVisible();

  await restore.click();
  await expect(dock.locator(".queue-item-text")).toHaveText("第二条排队文本");
  await expect(dock.locator(".queue-dock-count")).toHaveCount(0);
  await expect
    .poll(() => input.evaluate((el) => (el as HTMLElement).innerText))
    .toBe("正在写的草稿\n第一条编辑后");
  await expect(page.getByAltText("queued.png", { exact: true })).toBeVisible();
  await expect(page.getByAltText("draft.png", { exact: true })).toBeVisible();

  await edit.click();
  await editor.fill("消息尚未保存");
  await approve.click();
  await expect(page.getByRole("alert")).toContainText("这条消息已离开队列");
  await expect
    .poll(() => input.evaluate((el) => (el as HTMLElement).innerText))
    .toBe("正在写的草稿\n第一条编辑后");
});

test("switching main views preserves the chat reading position and draft image", async ({ page }) => {
  await open(page, "scenario=long&theme=light");
  await composer(page).fill("保留这张图和阅读位置");
  await page.locator('#main-view-chat input[type="file"][accept*="image/png"]').setInputFiles({
    name: "draft.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  });
  const image = page.getByRole("img", { name: "draft.png" });
  await expect(image).toBeVisible();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  await page.locator("[data-turn-id]").last().hover();
  await page.mouse.wheel(0, -900);
  await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(500);
  const before = await scrollMetrics(page);

  await openMainView(page, "文件");
  await expect(page.locator("#main-view-files")).toBeVisible();
  await expect(image).toBeHidden();
  await openMainView(page, /^对话$|^Chat$/);
  await expect(image).toBeVisible();
  await expect(composer(page)).toHaveText("保留这张图和阅读位置");
  expect(Math.abs((await scrollMetrics(page)).scrollTop - before.scrollTop)).toBeLessThan(4);
  expect(await callCount(page, "agent_prompt")).toBe(0);
});

test("a delayed terminal start keeps the add-tab list open and focused", async ({ page }) => {
  await open(page, "scenario=session");
  const spawn = await holdNextIpcResponse(page, "terminal_spawn");
  await openMainView(page, "终端");
  await spawn.waitForCapture();
  await page.getByRole("button", { name: "添加标签" }).click();
  const options = page.getByRole("listbox", { name: "添加标签" });
  await expect(options).toBeFocused();
  await spawn.release();
  await expect(page.locator(".xterm").first()).toBeVisible();
  await expect(options).toBeFocused();
  await options.getByRole("option", { name: "计划" }).click();
  await expect(page.locator("#main-view-plan")).toBeVisible();
});

test("terminal survives switching main views", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await composer(page).fill("请看这段终端输出");
  await openMainView(page, /^终端$|^Terminal$/);
  const term = page.locator(".xterm").first();
  await expect(term).toBeVisible();
  await expect(term).toContainText("mock");
  await term.evaluate((el) => el.setAttribute("data-regression-marker", "1"));

  await openMainView(page, /^变更$|^Changes$/);
  await expect(term).toBeHidden();
  await page.getByRole("button", { name: "关闭终端标签", exact: true }).click();
  await expect(page.locator("#main-tab-terminal")).toHaveCount(0);
  await openMainView(page, /^终端$|^Terminal$/);

  await expect(page.locator('.xterm[data-regression-marker="1"]')).toBeVisible();
  await expect(term).toContainText("mock");
  await page.getByRole("button", { name: "引用输出到对话" }).click();
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveText(/^请看这段终端输出[\s\S]*```text[\s\S]*mock[\s\S]*```$/);
  expect(await callCount(page, "agent_prompt")).toBe(0);
  expect(await callCount(page, "terminal_spawn")).toBe(1);
  expect(await callCount(page, "terminal_kill")).toBe(0);
});

test("Ctrl+B toggles sidebar outside terminal, and Alt+Arrows navigate session history", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside.bg-sidebar").first();
  await expect(sidebar).toBeVisible();

  await page.keyboard.press("Control+b");
  // 收起动画保留 aside 容器（宽度过渡到 0），因此断言不可见而非从 DOM 移除。
  await expect(sidebar).toBeHidden();

  await page.keyboard.press("Control+b");
  await expect(sidebar).toBeVisible();

  // Focus inside xterm: Ctrl+B and Ctrl+Shift+I must be owned by the terminal.
  await openMainView(page, /^终端$|^Terminal$/);
  const termInput = page.locator(".xterm-helper-textarea").first();
  await termInput.focus();
  await page.keyboard.press("Control+b");
  await expect(sidebar).toBeVisible();
  await page.keyboard.press("Control+Shift+I");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Click another session in the sidebar, verify Alt+Arrow inside textarea does not navigate away,
  // then verify Alt+Arrow outside textarea navigates back and forward.
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("修复 formatDuration");
  await page.getByText("重构侧边栏分组").click();
  await expect(page.locator("button", { hasText: "重构侧边栏分组" }).first()).toBeVisible();
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("重构侧边栏分组");

  await composer(page).focus();
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.locator("button", { hasText: "重构侧边栏分组" }).first()).toBeVisible();

  await composer(page).blur();
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.locator("button", { hasText: "修复 formatDuration" }).first()).toBeVisible();
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("修复 formatDuration");

  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.locator("button", { hasText: "重构侧边栏分组" }).first()).toBeVisible();
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("重构侧边栏分组");
});

test("sidebar width is draggable and clamped between 216px and 420px", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside").first();
  const box = await sidebar.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.width)).toBe(288);

  const handle = sidebar.getByRole("separator", { name: /拖拽调整侧边栏宽度|Resize sidebar/i }).first();
  const hBox = await handle.boundingBox();
  expect(hBox).not.toBeNull();

  const startX = hBox!.x + hBox!.width / 2;
  const startY = hBox!.y + hBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(100, startY);
  await page.mouse.up();

  const minBox = await sidebar.boundingBox();
  expect(Math.round(minBox!.width)).toBe(216);
});

test("sidebar session list hides its scrollbar while staying scrollable", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  const list = page.locator("aside").first().getByTestId("sidebar-scroll-area");
  await expect(list).toHaveCSS("scrollbar-width", "none");
  await expect(list).toHaveCSS("overflow-y", "auto");
});

test("sidebar rows reserve a stable action column at a small font size", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("pragent-font-size", "12");
    localStorage.setItem("pragent-sidebar-width", "216");
  });
  await open(page, "scenario=session");
  const row = page.locator("aside [data-session-row][data-active]:visible");
  const label = row.locator("button .truncate").first();
  await expect(label).toBeVisible();
  const before = (await label.boundingBox())!;
  await row.hover();
  const archive = row.getByRole("button", { name: "归档会话" });
  const more = row.getByRole("button", { name: "更多会话操作" });
  await expect(archive).toHaveCSS("opacity", "1");
  for (const button of [archive, more]) {
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
    expect(box.x).toBeGreaterThanOrEqual(before.x + before.width);
  }
  expect(await label.boundingBox()).toEqual(before);
  await page.mouse.move(700, 400);
  await more.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(archive).toBeFocused();
  expect(await label.boundingBox()).toEqual(before);
});

test("sidebar row menus are exclusive and restore keyboard focus through the IDE submenu", async ({ page }) => {
  await open(page, "scenario=session");
  const row = page.locator("aside [data-session-row][data-active]:visible");
  const more = row.getByRole("button", { name: "更多会话操作" });
  const workspace = page.locator("[data-workspace-group]").filter({ has: page.locator("[data-session-row][data-active]") });
  const actions = workspace.getByRole("button", { name: "更多工作区操作" });
  await more.press("ArrowDown");
  const sessionMenu = page.getByRole("menu", { name: "更多会话操作" });
  await expect(sessionMenu.getByRole("menuitem").first()).toBeFocused();
  await expect(sessionMenu.getByRole("menuitem")).toHaveCount(3);
  await expect(
    sessionMenu.getByRole("menuitem", { name: "导出 PRAgent 会话文件", exact: true })
  ).toBeVisible();
  await expect(sessionMenu.getByRole("menuitem", { name: "打开应用", exact: true })).toHaveCount(0);
  await expect(sessionMenu.getByRole("menuitem", { name: "应用中打开", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  await actions.press("ArrowDown");
  const menu = page.getByRole("menu", { name: "更多工作区操作" });
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const openIn = menu.getByRole("menuitem", { name: "应用中打开" });
  await expect(openIn).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const submenu = page.getByRole("menu", { name: "应用中打开" });
  await expect(submenu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(submenu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(submenu).toBeHidden();
  await expect(openIn).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await more.press("ArrowDown");
  await expect(sessionMenu).toBeVisible();
  await actions.click();
  await expect(page.getByRole("menu")).toHaveCount(1);
  await expect(page.getByRole("menu", { name: "更多工作区操作" })).toBeVisible();
  await openIn.hover();
  await expect(submenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(submenu).toBeHidden();
  await expect(openIn).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(actions).toBeFocused();
});

test("sidebar drawer keeps the IDE submenu separate and inside the viewport", async ({ page }) => {
  const height = 568;
  for (const width of [360, 480]) {
    await page.setViewportSize({ width, height });
    await open(page, "scenario=session");
    await page.getByRole("button", { name: "展开侧边栏" }).click();
    const workspace = page.locator("aside:visible [data-workspace-group]").filter({ has: page.locator("[data-session-row][data-active]") });
    const actions = workspace.getByRole("button", { name: "更多工作区操作" });
    await actions.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "更多工作区操作" });
    await menu.getByRole("menuitem").first().press("End");
    const openIn = menu.getByRole("menuitem", { name: "应用中打开" });
    await openIn.press("ArrowRight");
    const submenu = page.getByRole("menu", { name: "应用中打开" });
    await expect(submenu.getByRole("menuitem").first()).toBeFocused();
    await submenu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    const parent = (await menu.boundingBox())!;
    const child = (await submenu.boundingBox())!;
    const gap = width === 360 ? child.y - (parent.y + parent.height) : child.x - (parent.x + parent.width);
    expect(gap, `${width}px 抽屉的子菜单与主菜单应留有间距`).toBeGreaterThan(0);
    expect(child.x).toBeGreaterThanOrEqual(8);
    expect(child.y).toBeGreaterThanOrEqual(8);
    expect(child.x + child.width).toBeLessThanOrEqual(width - 8);
    expect(child.y + child.height).toBeLessThanOrEqual(height - 8);
    await page.keyboard.press("Escape");
    await expect(openIn).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(actions).toBeFocused();
  }
});

test("session archives immediately and can be undone from a two-second toast", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside").first();
  const row = sidebar
    .locator("[data-session-row]")
    .filter({ hasText: "长会话压力测试" })
    .first();
  await expect(row).toBeVisible();
  await row.getByRole("button").first().hover();

  const archive = row.getByRole("button", { name: "归档会话", exact: true });
  const more = row.getByRole("button", { name: "更多会话操作", exact: true });
  await expect(archive).toHaveCSS("opacity", "1");
  const archiveBox = await archive.boundingBox();
  const moreBox = await more.boundingBox();
  expect(archiveBox).not.toBeNull();
  expect(moreBox).not.toBeNull();
  expect(archiveBox!.x + archiveBox!.width).toBeLessThanOrEqual(moreBox!.x);

  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
  await archive.click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("alertdialog", { name: "归档会话" })).toHaveCount(0);
  await expect(sidebar.locator("[data-session-row] button:focus")).toHaveCount(1);
  const toast = page.locator(".pragent-toast-bottom-center").getByRole("status");
  const undo = toast.getByRole("button", { name: "撤销", exact: true });
  await expect(toast).toContainText("会话已归档");
  await expect(undo).toBeVisible();
  const toastBox = (await toast.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(toastBox.x + toastBox.width / 2).toBeCloseTo(viewport.width / 2, 0);
  expect(toastBox.y + toastBox.height).toBeCloseTo(viewport.height - 16, 0);
  await undo.click();
  await expect(row).toBeVisible();
  await expect(toast).toHaveCount(0);

  await row.hover();
  await archive.click();
  await expect(row).toHaveCount(0);
  await expect(toast).toBeVisible();
  await toast.hover();
  await undo.focus();
  await page.clock.runFor(1999);
  await expect(toast).toBeVisible();
  await page.clock.runFor(1);
  await expect(toast).toHaveCount(0);
  await expect(row).toHaveCount(0);
});

test("session card actions hide after mouse leaves and remain keyboard accessible", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  const sidebar = page.locator("aside").first();
  const row = sidebar.locator("[data-session-row]:visible").first();
  const openButton = row.locator("button").first();
  const archive = row.getByRole("button", { name: "归档会话", exact: true });
  const more = row.getByRole("button", { name: "更多会话操作", exact: true });

  // Clicking the card leaves focus on its open button; pointer-only users must not keep actions visible.
  await openButton.click();
  await page.mouse.move(800, 400);
  await expect(archive).toHaveCSS("opacity", "0");
  await expect(archive).toHaveCSS("pointer-events", "none");
  await expect(more).toHaveCSS("opacity", "0");

  // Keyboard navigation still reveals the actions via :focus-visible.
  await page.keyboard.press("Tab");
  await expect(archive).toBeFocused();
  await expect(archive).toHaveCSS("opacity", "1");

  const orb = row.locator(".pragent-running-orb");
  await composer(page).fill("测试慢响应");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  const orbVisible = () => orb.evaluate((el) => el.checkVisibility({ opacityProperty: true }));
  await expect.poll(orbVisible).toBe(true);

  await row.hover();
  await expect(archive).toHaveCSS("opacity", "1");
  await expect.poll(orbVisible).toBe(false);
  await page.mouse.move(800, 400);
  await expect(archive).toHaveCSS("opacity", "0");
  await expect(more).toHaveCSS("opacity", "0");
  await expect.poll(orbVisible).toBe(true);
});

test("移除工作区归档全部会话，保留其他工作区并支持单条恢复", async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("pragent-mock-ui-prefs")) {
      localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({
        archivedSessionIds: ["mock-other-1"], pinnedSessionIds: ["mock-session", "mock-other-3"],
      }));
    }
  });
  await open(page, "scenario=session&sessions=many&archiveOverflow");
  const sidebar = page.locator("aside").first();
  const workspace = sidebar.getByRole("button", { name: "pragent-sample", exact: true });
  await workspace.locator("..").getByRole("button", { name: "更多工作区操作" }).click();
  await page.getByRole("menuitem", { name: "删除工作区" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("归档其中的全部会话");
  await confirm.getByRole("button", { name: "确定", exact: true }).click();
  await expect(workspace).toHaveCount(0);
  await expect(sidebar.getByRole("button", { name: "another-repo", exact: true })).toBeVisible();
  const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem("pragent-mock-ui-prefs")!));
  await expect.poll(async () => (await prefs()).archivedSessionIds.length).toBe(208);
  const saved = await prefs();
  expect(saved.archivedSessionIds).toContain("mock-bulk-204");
  expect(saved.archivedSessionIds).not.toContain("mock-other-3");
  expect(saved.pinnedSessionIds).toEqual(["mock-other-3"]);
  await page.reload();
  await expect(sidebar.getByRole("button", { name: "another-repo", exact: true })).toBeVisible();
  expect((await prefs()).archivedSessionIds).toEqual(saved.archivedSessionIds);
  await page.getByRole("button", { name: "应用工具", exact: true }).click();
  await page.getByRole("menuitem", { name: "管理归档会话", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  const rows = dialog.getByRole("list", { name: "归档会话" }).getByRole("listitem");
  await expect(rows).toHaveCount(208, { timeout: 15000 });
  await rows.filter({ hasText: "修复 formatDuration" }).getByRole("button", { name: "撤销归档" }).click();
  await expect(rows).toHaveCount(207);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(workspace).toBeVisible();
  if (await workspace.getAttribute("aria-expanded") === "false") await workspace.click();
  await expect(sidebar.getByText("修复 formatDuration", { exact: true })).toBeVisible();
});

test("archives many sessions in a row and keeps them archived after a reload", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const sidebar = page.locator("aside").first();
  const names = ["修复 formatDuration", "长会话压力测试", "重构侧边栏分组"];
  for (const name of names) {
    const row = sidebar.locator("[data-session-row]").filter({ hasText: name }).first();
    await expect(row).toBeVisible();
    await row.hover();
    await row.getByRole("button", { name: "归档会话", exact: true }).click();
    await expect(row).toHaveCount(0);
  }
  const saved = await page.evaluate(() => localStorage.getItem("pragent-mock-ui-prefs"));
  expect(JSON.parse(saved!).archivedSessionIds).toHaveLength(names.length);

  await page.reload();
  for (const name of names) {
    await expect(sidebar.locator("[data-session-row]").filter({ hasText: name })).toHaveCount(0);
  }
  const archived = await page.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem("pragent-mock-ui-prefs")!);
    return prefs.archivedSessionIds.length;
  });
  expect(archived).toBe(names.length);
});

test("归档会话可按标题和工作区筛选，清除搜索后才能全部删除", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({
    archivedSessionIds: ["mock-other-1", "mock-other-2", "mock-other-3"],
  })));
  await open(page, "scenario=session&theme=light");
  await page.getByRole("button", { name: "应用工具", exact: true }).click();
  await page.getByRole("menuitem", { name: "管理归档会话", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const list = settings.getByRole("list", { name: "归档会话" });
  const search = settings.getByRole("searchbox", { name: "搜索标题或工作区" });
  const all = settings.getByRole("button", { name: "全部删除" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await search.fill("DEMO\\another-repo");
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("排查终端乱码");
  await expect(all).toBeDisabled();
  await search.fill("不匹配的标题");
  await expect(settings.getByText("没有匹配的归档会话")).toBeVisible();
  await search.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await all.click();
  const confirm = page.getByRole("alertdialog", { name: "删除全部归档会话？" });
  await expect(confirm).toContainText("所有工作区的 3 条归档会话");
  await expect(confirm.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(all).toBeFocused();
  expect(await callCount(page, "session_delete")).toBe(0);
  await search.fill("侧边栏");
  await list.getByRole("button", { name: "撤销归档" }).click();
  await expect(settings.getByText("没有匹配的归档会话")).toBeVisible();
  await settings.locator(".pragent-archive-tools").getByRole("button", { name: "清除搜索" }).click();
  await expect(search).toBeFocused();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(page.locator("aside [data-session-row]").filter({ hasText: "重构侧边栏分组" })).toBeVisible();
});

test("全部删除只处理归档会话，失败的记录可单独重试", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({
    archivedSessionIds: ["mock-other-1", "mock-other-2", "mock-other-3"],
  })));
  await open(page, "scenario=session&theme=dark");
  await page.getByRole("button", { name: "应用工具", exact: true }).click();
  await page.getByRole("menuitem", { name: "管理归档会话", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const list = settings.getByRole("list", { name: "归档会话" });
  await settings.getByRole("button", { name: "全部删除" }).click();
  const calls = await page.evaluateHandle(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: { sessionPath?: string }) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke.bind(ipc);
    const deleted: string[] = [];
    ipc.invoke = async (cmd, args) => {
      if (cmd === "session_delete") {
        deleted.push(args.sessionPath!.split("/").pop()!);
        if (deleted.length === 2) throw new Error("会话正在运行");
      }
      return invoke(cmd, args);
    };
    return deleted;
  });
  const before = await callCount(page, "session_list");
  const held = await holdNextIpcResponse(page, "session_delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "彻底删除" }).click();
  await held.waitForCapture();
  await expect(settings.getByRole("button", { name: "删除中…" })).toBeDisabled();
  await expect(list.getByRole("button", { name: "撤销归档" }).first()).toBeDisabled();
  await held.release();
  await expect(page.getByRole("alert")).toContainText("1 条会话删除失败");
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("重构侧边栏分组");
  expect(await calls.jsonValue()).toEqual(["mock-other-1.jsonl", "mock-other-2.jsonl", "mock-other-3.jsonl"]);
  expect(await callCount(page, "session_list")).toBe(before + 1);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("pragent-mock-ui-prefs")!).archivedSessionIds);
  await expect.poll(saved).toEqual(["mock-other-2"]);
  await list.getByRole("button", { name: "彻底删除" }).click();
  const confirm = page.getByRole("alertdialog", { name: "删除会话" });
  await expect(confirm).toContainText("重构侧边栏分组");
  await confirm.getByRole("button", { name: "彻底删除" }).click();
  await expect(settings.getByText("暂无归档会话")).toBeVisible();
  await expect(settings.getByRole("button", { name: "全部删除" })).toHaveCount(0);
  await expect.poll(saved).toEqual([]);
});

async function holdNextIpcResponse(page: Page, command: string) {
  const response = await page.evaluateHandle((target) => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    const gate = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    ipc.invoke = async (cmd, ...args) => {
      if (cmd !== target) return invoke.call(ipc, cmd, ...args);
      ipc.invoke = invoke;
      const snapshot = await invoke.call(ipc, cmd, ...args);
      captured.resolve();
      await gate.promise;
      return snapshot;
    };
    return { captured: captured.promise, release: gate.resolve };
  }, command);
  return {
    waitForCapture: () => response.evaluate((held) => held.captured),
    release: () => response.evaluate(async (held) => {
      held.release();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }),
  };
}

test("a late file link does not interrupt the next workspace", async ({ page }) => {
  await open(page, "scenario=session&lineLinks");
  await page.locator("[data-turn-id] button[aria-expanded=false]").first().click();
  const preview = await holdNextIpcResponse(page, "workspace_read_file_preview");
  await page.getByRole("link", { name: "查看第 2–3 行" }).click();
  await preview.waitForCapture();
  const sidebar = page.locator("aside").first();
  const workspace = sidebar.getByRole("button", { name: /another-repo/ }).first();
  if (await workspace.getAttribute("aria-expanded") === "false") await workspace.click();
  await sidebar.getByRole("button", { name: "排查终端乱码" }).click();
  await expect(page.getByText("这是「排查终端乱码」的会话内容。")).toBeVisible();
  await composer(page).fill("继续在这个项目里工作");
  await preview.release();
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
  await expect(page.locator("#main-tab-chat")).toHaveAttribute("aria-selected", "true");
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveText("继续在这个项目里工作");
});

test("a late Downloads lookup cannot start a preview in the next workspace", async ({ page }) => {
  await open(page, "scenario=session&downloadsLink");
  const lookup = await holdNextIpcResponse(page, "plugin:path|resolve_directory");
  await page.locator("button.pragent-file-chip-clickable").filter({ hasText: ".txt" }).click();
  await lookup.waitForCapture();
  const attempts = await callCount(page, "workspace_read_file_preview");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /another-repo/ }).first().click();
  await sidebar.getByRole("button", { name: "排查终端乱码" }).click();
  await expect(page.getByText("这是「排查终端乱码」的会话内容。")).toBeVisible();
  await lookup.release();
  expect(await callCount(page, "workspace_read_file_preview")).toBe(attempts);
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
  await expect(page.locator("#main-tab-chat")).toHaveAttribute("aria-selected", "true");
});

test("a failed file link still reports the error and can be retried", async ({ page }) => {
  await open(page, "scenario=session&lineLinks");
  await page.keyboard.press("Control+o");
  await page.evaluate(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (cmd, ...args) => {
      if (cmd !== "workspace_read_file_preview") return invoke.call(ipc, cmd, ...args);
      ipc.invoke = invoke;
      throw new Error("暂时无法读取");
    };
  });
  const link = page.getByRole("link", { name: "查看第 2–3 行" });
  await link.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("无法打开文件：src/lib/format.ts");
  await dialog.getByRole("button", { name: "确定" }).click();
  await link.click();
  await expect(page.locator('#main-view-files mark[data-source-line="2"]')).toBeInViewport();
});

test("message search keeps its feedback in place from loading to no matches", async ({ page }) => {
  await open(page, "scenario=session");
  await composer(page).fill("/resume");
  await composer(page).press("Control+Enter");
  const sidebar = page.getByRole("complementary").first();
  const input = sidebar.getByRole("textbox", { name: "搜索工作区或会话..." });
  const search = sidebar.getByRole("button", { name: "搜索消息正文" });
  await input.fill("not-a-present-message");
  await expect(sidebar.getByText("没有匹配的工作区或会话")).toBeVisible();
  const request = await holdNextIpcResponse(page, "session_search");
  await input.press("Enter");
  await request.waitForCapture();
  const results = sidebar.getByRole("region", { name: "搜索消息正文" });
  await expect(search).toBeDisabled();
  await expect(results.getByRole("status")).toHaveText("正在搜索消息…");
  await input.press("Enter");
  expect(await callCount(page, "session_search")).toBe(1);
  const loadingBox = await results.boundingBox();
  await request.release();
  await expect(results.getByRole("status")).toHaveText("未找到匹配的消息");
  await expect(search).toBeEnabled();
  expect(await results.boundingBox()).toEqual(loadingBox);
  await expect(sidebar.getByText("暂无工作区，点击右上角添加")).toHaveCount(0);
});

async function holdCompletedTurnReload(page: Page, prompt: string) {
  await open(page, "scenario=session");
  const reload = await holdNextIpcResponse(page, "session_load");
  await composer(page).fill(prompt);
  await composer(page).press("Enter");
  await reload.waitForCapture();
  return reload.release;
}

for (const command of ["session_load", "session_switch_branch"]) {
  test(`a delayed ${command} response cannot reopen a deleted session`, async ({ page }) => {
    await open(page, "scenario=session");
    const currentRow = page.locator('aside [aria-current="page"]');
    const turn = page.locator('[data-turn-id="u1"]');
    const response = await holdNextIpcResponse(page, command);
    if (command === "session_load") {
      await currentRow.click();
    } else {
      const more = turn.getByRole("button", { name: "更多操作" }).last();
      await more.hover();
      await more.click();
      await page.getByRole("menuitem", { name: "回到此分支" }).click();
    }
    await response.waitForCapture();

    await page.evaluate(async () => {
      const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
      const current = useSessionStore.getState().current;
      if (current) await useSessionStore.getState().deleteSession(current.sessionPath);
    });
    await expect(turn).toHaveCount(0);
    await response.release();
    await expect(turn).toHaveCount(0);
    await expect(currentRow).toHaveCount(0);
  });
}

test("a delayed session reload cannot erase a later completed turn", async ({ page }) => {
  const releaseReload = await holdCompletedTurnReload(page, "测试文档预览");
  await composer(page).fill("测试命令标题");
  await composer(page).press("Enter");
  // The mock only adds this final reply to the persisted snapshot.
  const latestReply = page.getByText("已找到代理相关定义。", { exact: true });
  await expect(latestReply).toBeVisible();
  await releaseReload();
  await expect(latestReply).toBeVisible();
});

test("a delayed session reload cannot erase a completed inline command", async ({ page }) => {
  const releaseReload = await holdCompletedTurnReload(page, "测试命令标题");
  await composer(page).fill("!echo inline-result");
  await composer(page).press("Enter");
  const result = page.getByText("exit 0", { exact: true });
  await expect(result).toHaveCount(0);
  await releaseReload();
  await expect(result).toHaveCount(0);
  await expect(page.locator("code").filter({ hasText: "echo inline-result" })).toBeVisible();
  await expect(page.getByText("已找到代理相关定义。", { exact: true })).toBeVisible();
});

async function bookmarkFirstReply(page: Page, label: string) {
  const more = page.locator('[data-turn-id="u1"]').getByRole("button", { name: "更多操作" }).last();
  await more.hover();
  await more.click();
  await page.getByRole("menuitem", { name: "添加书签" }).click();
  const input = page.getByRole("textbox", { name: /书签名称/ });
  await input.fill(label);
  await input.press("Enter");
}

test("a delayed session reload preserves both a new bookmark and the persisted reply", async ({ page }) => {
  const releaseReload = await holdCompletedTurnReload(page, "测试命令标题");
  await bookmarkFirstReply(page, "修复要点");
  const bookmark = page.getByText("修复要点", { exact: true });
  await expect(bookmark).toBeVisible();
  await releaseReload();
  await expect(page.getByText("已找到代理相关定义。", { exact: true })).toBeVisible();
  await expect(bookmark).toBeVisible();
});

test("background session completion shows unread badge in sidebar and clears on open", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&speed=slow");
  await composer(page).fill("后台运行一条消息");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  const sidebar = page.locator("aside.bg-sidebar");
  await sidebar.getByText("重构侧边栏分组").click();
  await waitForRunsToFinish(page);

  const originRow = sidebar.getByRole("button", { name: /修复 formatDuration/ }).first();
  const completedBadge = originRow.getByText(/已完成|Done/i, { exact: true });
  await expect(completedBadge).toBeVisible();

  await originRow.click();
  await expect(completedBadge).toHaveCount(0);
});

test("Ctrl+Shift+M no longer opens a permission menu; model and effort shortcuts still work", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  await page.keyboard.press("Control+Shift+M");
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await callCount(page, "config_save_settings")).toBe(0);

  await page.keyboard.press("Control+Shift+I");
  const modelMenu = page.getByRole("menu", { name: "模型", exact: true });
  await expect(modelMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modelMenu).toBeHidden();

  await page.keyboard.press("Control+Shift+E");
  const effortMenu = page.getByRole("menu", { name: "推理等级", exact: true });
  await expect(effortMenu).toBeVisible();
  await page.keyboard.press("4");
  await expect(effortMenu).toBeHidden();
  await expect(page.getByRole("button", { name: /Mock Sonnet/i }).locator(".pragent-model-effort")).toHaveText("中");
});

test("turn jump expands window and scrolls to out-of-window turns", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect(page.locator('[data-turn-id="lu0"]')).toHaveCount(0);

  await page.getByRole("button", { name: "跳转到第 1 轮" }).click();
  await expect(page.locator('[data-turn-id="lu0"]').first()).toBeVisible();
});

test("turn jump from bottom reaches an already-rendered earlier turn and stays there", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);

  // lu100 is inside the rendered 300-entry window (turns 85..159), offscreen above.
  const target = page.locator('[data-turn-id="lu100"]').first();
  await expect(target).toBeAttached();

  await page.getByRole("button", { name: "跳转到第 101 轮" }).click();
  await expect(target).toBeInViewport();
  await page.waitForTimeout(600);
  await expect(target).toBeInViewport();
  expect(await distanceFromBottom(page)).toBeGreaterThan(200);
});

test("plain typing in a long chat avoids page scans and keeps the caret at the text edge", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  const input = composer(page);
  await input.fill("继续");
  const before = (await probe(page)).turnRenders?.lu120 ?? 0;
  expect(before).toBeGreaterThan(0);

  // 测工作量而非毫秒数，避免机器负载影响断言。只统计编辑器内的选区和弹窗查询。
  const monitor = await input.evaluateHandle((editor) => {
    const query = document.querySelector;
    const clone = Range.prototype.cloneContents;
    const counts = { modalScans: 0, selectionCopies: 0 };
    document.querySelector = function (selector: string) {
      if (selector.includes("aria-modal")) counts.modalScans++;
      return query.call(document, selector);
    } as typeof document.querySelector;
    Range.prototype.cloneContents = function () {
      if (editor.contains(this.commonAncestorContainer)) counts.selectionCopies++;
      return clone.call(this);
    };
    let firstFrame: Promise<number>;
    const measure = () => {
      firstFrame = new Promise<number>((resolve) => requestAnimationFrame(() => {
        const edge = getSelection()!.getRangeAt(0).getBoundingClientRect().left;
        const caret = document.querySelector(".dsh-smooth-caret")!.getBoundingClientRect().left;
        resolve(Math.abs(edge - caret));
      }));
    };
    editor.addEventListener("input", measure);
    return async () => {
      editor.removeEventListener("input", measure);
      document.querySelector = query;
      Range.prototype.cloneContents = clone;
      return { counts, delta: await firstFrame };
    };
  });
  await page.keyboard.type("typing");
  const { counts, delta } = await monitor.evaluate((stop) => stop());
  expect(counts).toEqual({ modalScans: 0, selectionCopies: 0 });
  expect(delta).toBeLessThan(1);
  expect((await probe(page)).turnRenders?.lu120).toBe(before);
  await expect(input).toHaveText("继续typing");
  await input.press("ArrowUp");
  await expect(input).not.toHaveText("继续typing");
  await input.press("ArrowDown");
  await expect(input).toHaveText("继续typing");
});

test("IME composition keeps the unsent draft intact during a long streaming reply", async ({ page }) => {
  await open(page, "scenario=long&speed=slow");
  const input = composer(page);
  await input.fill("请继续");
  await input.press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  await expect(input).toHaveText("");
  await page.waitForFunction(
    () => document.querySelector("[data-stream-answer]")?.textContent?.includes("收到"),
    undefined,
    { timeout: 25_000 }
  );
  await input.pressSequentially("check:");
  const cdp = await page.context().newCDPSession(page);
  for (const text of ["n", "ni", "nihao"]) {
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await expect(input).toHaveText(`check:${text}`);
  }
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
  await cdp.send("Input.insertText", { text: "你好" });
  await page.keyboard.type("abc");
  await expect(input).toHaveText("check:你好abc");
  await expect(input).toBeFocused();
  expect((await probe(page)).activeRuns).toBe(1);
  expect(await callCount(page, "agent_prompt")).toBe(1);
  await expect.poll(() => page.evaluate(() =>
    localStorage.getItem("pragent-drafts-v1")?.includes("check:你好abc")
  )).toBe(true);
  await waitForRunsToFinish(page);
  await expect(input).toHaveText("check:你好abc");
});

test("historical turns do not re-render while a reply streams", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  const before = (await probe(page)).turnRenders?.["lu120"] ?? 0;
  expect(before).toBeGreaterThan(0);

  await composer(page).fill("流式期间不要重渲染历史轮次");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  await page.waitForTimeout(1500);
  const during = (await probe(page)).turnRenders?.["lu120"];
  expect(during).toBe(before);
  await waitForRunsToFinish(page);
});

test("switching theme synchronizes xterm palette", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await openMainView(page, /^终端$|^Terminal$/);
  const viewport = page.locator(".xterm-viewport").first();
  await expect(viewport).toBeVisible();
  const terminalBgValue = () =>
    page.evaluate(() => {
      const raw = getComputedStyle(document.documentElement)
        .getPropertyValue("--ui-term-bg")
        .trim();
      const probe = document.createElement("div");
      probe.style.backgroundColor = raw;
      document.body.appendChild(probe);
      const rgb = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return rgb;
    });
  await expect
    .poll(() => viewport.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(await terminalBgValue());

  const themeBtn = page.getByRole("button", { name: /外观主题|Appearance theme/i }).first();
  for (let i = 0; i < 3; i++) {
    const cur = await page.locator("html").getAttribute("data-theme");
    if (cur === "light") break;
    await themeBtn.click();
  }
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect
    .poll(() => viewport.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(await terminalBgValue());
});

test("main view shortcuts respect editors and terminal input", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.evaluate(async () => {
    const path = "/src/stores/useAppStore.ts";
    (await import(path)).useAppStore.setState({ hotkeys: {
      toggleWorkbench: "Mod+\\", toggleDiffPane: "Mod+Shift+D",
      toggleTerminalPane: "Mod+`", toggleTranscriptView: "Mod+O",
    } });
  });

  await page.keyboard.press("Control+Shift+D");
  await expect(page.locator("#main-view-changes")).toBeVisible();

  await page.keyboard.press("Control+Backquote");
  const terminalView = page.locator("#main-view-terminal");
  const term = page.locator(".xterm").first();
  await expect(terminalView).toBeVisible();
  await expect(term).toBeVisible();

  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press("Control+Backquote");
  await page.keyboard.press("Control+Shift+D");
  await expect(terminalView).toBeVisible();

  await openMainView(page, /^变更$|^Changes$/);
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await expect(page.locator("#main-view-changes")).toBeHidden();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-changes")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();

  const toggleBtn = page.locator("[data-turn-id] button[aria-expanded]").first();
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Control+o");
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Control+o");
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");

  await openMainView(page, /^文件$|^Files$/);
  await page.getByRole("textbox", { name: "过滤文件名..." }).focus();
  await page.keyboard.press("Control+Backquote");
  await page.keyboard.press("Control+Shift+D");
  await expect(page.locator("#main-view-files")).toBeVisible();
});

test("Ctrl+/ opens shortcut cheatsheet and links to hotkey settings", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Slash");
  const dialog = page.getByRole("dialog", { name: /快捷键总表|Keyboard Shortcuts/i });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/权限模式菜单|Permission Mode Menu/)).toHaveCount(0);

  await dialog.getByRole("button", { name: /自定义快捷键|Customize Shortcuts/i }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: /设置|Settings/i })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: /设置|Settings/i })).toBeHidden();
});

test("font preferences use bundled variable fonts and apply custom fonts live", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const root = page.locator("html");
  const prose = page.locator(".prose-dsh").first();
  await expect(root).toHaveAttribute("data-palette", "aurora");
  await expect(root).toHaveAttribute("data-prose-font", "auto");
  await expect(prose).toHaveCSS("font-family", /Claude Style Inter/);

  // 极光默认使用无衬线；切换到暖陶后，验证衬线变量字体生效且不再暴露本机字体开关。
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "外观与对话", exact: true }).click();
  await settings.getByRole("button", { name: /暖陶纸韵|Claude Editorial/ }).click();
  await expect(root).toHaveAttribute("data-palette", "claude");
  const initialFonts = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const proseEl = document.querySelector(".prose-dsh");
    return {
      sans: rootStyle.getPropertyValue("--ui-font-sans"),
      serif: rootStyle.getPropertyValue("--ui-font-serif"),
      proseFamily: proseEl ? getComputedStyle(proseEl).fontFamily : "",
    };
  });
  expect(initialFonts.sans).toContain("Claude Style Inter");
  expect(initialFonts.serif).toContain("Claude Style Noto Serif");
  expect(initialFonts.proseFamily).toContain("Claude Style Noto Serif");

  await settings.getByRole("button", { name: /排版与布局细节|Typography and layout details/i }).click();
  await expect(settings.locator(".prose-dsh")).toHaveCSS("font-family", /Claude Style Noto Serif/);
  await expect(settings.getByText(/优先使用本机已安装的 Anthropic 字体|Prefer locally installed Anthropic fonts/i)).toHaveCount(0);

  await settings.getByPlaceholder(/JetBrains Mono/i).fill("Fira Code");
  const customMono = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--ui-font-mono")
  );
  expect(customMono.startsWith("Fira Code")).toBe(true);

  const code = settings.locator(".prose-dsh pre code");
  await expect(code).toHaveCSS("font-family", /Fira Code/);
  await settings.getByRole("slider", { name: "基础字号" }).press("End");
  await expect(settings.locator(".prose-dsh")).toHaveCSS("font-size", "17px");
  await expect(code).toHaveCSS("font-size", "16px");
  await expect(code).toHaveCSS("font-variant-ligatures", "contextual");
  await settings.getByRole("switch", { name: "代码字体连字" }).click();
  await expect(code).toHaveCSS("font-variant-ligatures", "none");
  await expect(settings.getByText("17 px · 随预设 · 连字关闭")).toBeVisible();

  const width = settings.getByRole("slider", { name: "正文显示宽度" });
  const reset = settings.getByRole("button", { name: "恢复自适应宽度" });
  await expect(reset).toBeDisabled();
  await width.press("End");
  await expect(width).toHaveAttribute("aria-valuetext", "1600 px");
  await reset.click();
  await expect(width).toHaveAttribute("aria-valuetext", "自适应");
  await expect(root).toHaveAttribute("data-chat-width-mode", "auto");
});

test("settings modal supports nav search filtering and theme buttons", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();

  // Theme segmented control updates aria-pressed & document theme
  await settings.getByRole("button", { name: "外观与对话", exact: true }).click();
  const lightBtn = settings.getByRole("button", { name: /^浅色$|^Light$/i });
  await lightBtn.click();
  await expect(lightBtn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // Left sidebar search filters nav items and Enter switches to top match
  const searchInput = settings.getByPlaceholder(/搜索设置|Search/i);
  await searchInput.fill("hotkeys");
  await expect(settings.getByRole("button", { name: /快捷键|Hotkeys/i })).toBeVisible();
  await expect(settings.getByRole("button", { name: /通用|General/i })).toBeHidden();
  await searchInput.press("Enter");
  await expect(settings.getByRole("heading", { name: /快捷键|Hotkeys/i })).toBeVisible();

  // A folded group is revealed by search instead of hiding the matching setting.
  await searchInput.fill("自动更新");
  await expect(settings.getByRole("button", { name: "关于与更新" })).toBeVisible();
  await searchInput.press("Enter");
  await expect(
    settings.getByText(/启动时自动检查并下载更新|Check and download updates automatically/i)
  ).toBeVisible();
});

test("narrow settings keep navigation, presets and switches usable across font sizes", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 610 });
  await open(page, "scenario=session&theme=light");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const nav = settings.getByRole("navigation");
  const body = settings.locator(".pragent-settings-scroll");
  await expect(nav.getByRole("button", { name: "通用设置" })).toBeInViewport();
  await nav.getByRole("button", { name: "外观与对话" }).click();
  await expect(settings.locator(".pragent-settings-preset")).toHaveCount(6);
  const size = settings.getByRole("slider", { name: "基础字号" });
  for (const [key, value] of [["Home", "12"], ["End", "17"]] as const) {
    await size.press(key);
    await expect(size).toHaveValue(value);
    const bounds = await body.evaluate((el) => ({
      overflow: el.scrollWidth - el.clientWidth,
      scroll: el.scrollHeight - el.clientHeight,
      bottom: el.getBoundingClientRect().bottom,
      dialogBottom: el.closest('[role="dialog"]')!.getBoundingClientRect().bottom,
    }));
    expect(bounds.overflow).toBe(0);
    expect(bounds.scroll).toBeGreaterThan(0);
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.dialogBottom);
    for (const checked of [false, true]) {
      const track = settings.locator(`.pragent-switch-track[data-checked="${checked}"]`).first();
      const gap = await track.evaluate((el, on) => {
        const rail = el.getBoundingClientRect();
        const thumb = el.querySelector(".pragent-switch-thumb")!.getBoundingClientRect();
        return on ? rail.right - thumb.right : thumb.left - rail.left;
      }, checked);
      expect(gap).toBeCloseTo(3, 0);
    }
  }
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await settings.getByTestId("settings-about-update-card").click();
  await expect(settings.getByText("启动时自动检查并下载更新")).toBeInViewport();
  await nav.getByRole("button", { name: "快捷键" }).click();
  await expect(settings.getByRole("heading", { level: 1, name: "快捷键" })).toBeInViewport();
  await expect(body).toHaveJSProperty("scrollTop", 0);

  const search = settings.getByPlaceholder(/搜索设置/);
  await search.fill("hotkeys");
  await settings.getByRole("button", { name: "清除搜索" }).click();
  await expect(search).toBeFocused();
  await expect(nav.getByRole("button", { name: "快捷键" })).toBeInViewport({ ratio: 1 });
});

test("settings release shortcut recording on blur and restore search focus after clearing", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const nav = settings.getByRole("navigation");
  const keys = nav.getByRole("button", { name: "快捷键" });
  await keys.click();
  const record = settings.getByRole("button", { name: /^新建会话:/ });
  const original = await record.innerText();
  await record.click();
  await expect(record).toHaveAttribute("aria-pressed", "true");
  await nav.getByRole("button", { name: "通用设置" }).click();
  const search = settings.getByPlaceholder(/搜索设置/);
  await search.pressSequentially("mcp");
  await expect(search).toHaveValue("mcp");
  await settings.getByRole("button", { name: "清除搜索" }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await keys.click();
  await expect(record).toHaveText(original);
  await record.click();
  await page.keyboard.press("Escape");
  await expect(record).toHaveAttribute("aria-pressed", "false");
  await expect(record).toHaveText(original);
});

test("设置搜索只临时展开目标行并保持手动展开状态", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const search = dialog.getByPlaceholder(/搜索设置/);
  await search.fill("压缩阈值");
  await search.press("Enter");
  const threshold = dialog.getByRole("spinbutton", { name: "自动压缩阈值" });
  const connection = dialog.getByRole("button", { name: "连接设置", exact: true });
  await expect(threshold).toBeInViewport();
  await expect(connection).toHaveAttribute("aria-expanded", "false");
  await search.fill("");
  await expect(threshold).toBeHidden();
  await connection.click();
  await search.fill("代理");
  await expect(dialog.getByRole("textbox", { name: /可选代理地址/ })).toBeInViewport();
  await search.fill("");
  await expect(connection).toHaveAttribute("aria-expanded", "true");
});

test("settings pages render a single page-level heading", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();

  await expect(settings.getByRole("heading", { name: "基础设置" })).toHaveCount(0);
  for (const nav of ["通用设置", "智能体", "模型管理", "外观与对话", "桌面自动化", "扩展能力", "插件管理", "快捷键"]) {
    await settings.getByRole("button", { name: nav, exact: true }).click();
    const heading = settings.getByRole("heading", { level: 1 });
    await expect(heading).toHaveCount(1);
    await expect(heading).toHaveText(nav);
  }
  await expect(settings.getByRole("button", { name: "指令", exact: true })).toHaveCount(0);
  await expect(settings.getByRole("navigation").getByRole("button", { name: /用量统计|归档会话/ })).toHaveCount(0);
});

test("快捷键默认只保留常用操作，其余显示未设置", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "快捷键", exact: true }).click();

  await expect(settings.getByRole("button", { name: "展开 / 收起左侧边栏: Ctrl+B", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "新建会话: Ctrl+N", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "打开设置: Ctrl+,", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "聚焦输入框: Ctrl+L", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "中断当前生成: Esc", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "切换 / 取消计划模式: 未设置", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "往返最近使用的工具与对话: 未设置", exact: true })).toBeVisible();
});
test("设置搜索定位管理入口和已改绑的快捷键", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.keyboard.press("Control+Comma");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const search = dialog.getByPlaceholder(/搜索设置/);
  const match = dialog.locator("[data-search-match]");
  for (const [query, id] of [
    ["API Key", "model.credentials"], ["参考库", "model.fingerprint"],
    ["搜索密钥", "settings.webSearchKeys"],
    ["技能", "extension.skills"], ["MCP", "extension.mcp"],
    ["安装本地插件", "plugin.install"], ["打开终端视图", "hotkeys.action.toggleTerminalPane"],
  ]) {
    await search.fill(query);
    await search.press("Enter");
    await expect(match).toHaveAttribute("data-setting", id);
    await expect(match).toBeInViewport();
  }
  await match.getByRole("button").click();
  await page.keyboard.press("Control+Shift+Y");
  await search.fill("Ctrl+Shift+Y");
  await search.press("Enter");
  await expect(match).toContainText("打开终端视图");
  await search.clear();
  await expect(match).toHaveCount(0);
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveCount(3);
});

test("settings keep palette presets visible while secondary options are folded", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();

  await settings.getByRole("button", { name: "外观与对话", exact: true }).click();
  const presets = settings.getByRole("button", { name: /排版与布局细节|Typography and layout details/i });
  const neutralBlue = settings.getByRole("button", { name: /灰阶清蓝|Neutral Blue/i });
  await expect(presets).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByRole("heading", { name: /色彩主题预设|Color & Typography Preset/i })).toBeVisible();
  await expect(neutralBlue).toBeVisible();
  await expect(settings.getByPlaceholder(/JetBrains Mono/i)).toHaveCount(0);

  await neutralBlue.click();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "harness");

  await presets.click();
  await expect(presets).toHaveAttribute("aria-expanded", "true");
  await expect(settings.getByPlaceholder(/JetBrains Mono/i)).toBeVisible();
  await presets.click();
  await expect(presets).toHaveAttribute("aria-expanded", "false");
  await expect(neutralBlue).toBeVisible();

  await settings.getByPlaceholder(/搜索设置|Search/i).fill("连字");
  await expect(presets).toHaveAttribute("aria-expanded", "true");
  await expect(settings.getByRole("switch", { name: /代码字体连字|Code Font Ligatures/i })).toBeVisible();
  await expect(settings.locator('[data-search-match="true"]')).toBeInViewport();
  await settings.getByRole("button", { name: "清除搜索" }).click();
  await expect(presets).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByTestId("settings-about-update-card")).toBeVisible();
});

test("reasoning levels hide redundant API values and save explicit mappings", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  const openModel = async () => {
    await settings.getByRole("button", { name: "编辑", exact: true }).click();
    await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();
  };
  const savedLevels = () => page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).modelsConfig.providers.mock.models[0].reasoningLevels;
  });
  await openModel();

  const lowApi = editor.getByRole("button", { name: "low 的 API 参数值" });
  await expect(lowApi).toContainText("→ minimal");
  await expect(editor.getByRole("button", { name: "high 的 API 参数值" })).toHaveText("API");
  await expect(editor.getByRole("textbox", { name: /API 参数值/ })).toHaveCount(0);

  const low = editor.getByRole("combobox", { name: "档位 1" });
  await low.click();
  const lowMenu = page.getByRole("listbox", { name: "档位 1" });
  await expect(lowMenu.getByRole("option", { name: "medium", exact: true })).toBeVisible();
  // Already configured tiers are omitted instead of rendered as disabled rows.
  await expect(lowMenu.getByRole("option", { name: "high", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(lowMenu).toHaveCount(0);
  await lowApi.press("Enter");
  const apiValue = editor.getByRole("textbox", { name: /low 的 API 参数值/ });
  await expect(apiValue).toHaveValue("minimal");
  await apiValue.fill("balanced");
  await lowApi.click();

  await editor.getByRole("combobox", { name: "档位 2" }).click();
  await page
    .getByRole("listbox", { name: "档位 2" })
    .getByRole("option", { name: "medium", exact: true })
    .click();
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(await savedLevels()).toEqual([
    { level: "low", apiValue: "balanced" },
    { level: "medium", apiValue: "medium" },
  ]);

  await openModel();
  await expect(lowApi).toContainText("→ balanced");
  await expect(editor.getByRole("button", { name: "medium 的 API 参数值" })).toHaveText("API");
  await lowApi.click();
  await apiValue.fill("");
  await lowApi.click();
  await expect(lowApi).toHaveText("API");
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await savedLevels())?.[0]).toEqual({ level: "low", apiValue: "low" });
});

test("completed turn shows recorded file diffs and command rows separately from repository changes", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  const completedToggle = page.locator(".pragent-task-toggle").first();
  await expect(completedToggle).toBeVisible();
  await expect(completedToggle.locator(".pragent-task-summary-pill")).toHaveCount(0);

  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  const diffBtn = receipt.getByRole("button", { name: /本轮变更与命令/ });
  await expect(diffBtn).toBeVisible();
  await expect(diffBtn).toContainText("+4");
  await expect(diffBtn).toContainText("−2");

  await diffBtn.click();
  await expect(diffBtn).toHaveAttribute("aria-expanded", "true");
  await receipt.getByRole("button", { name: /^src\/lib\/format\.ts/ }).click();
  await expect(receipt.getByText(/Number\.isFinite\(ms\)/)).toBeVisible();
  await expect(receipt.locator('[data-failed="false"]').first()).toBeVisible();
  await receipt.getByRole("button", { name: "仓库变更" }).click();
  const changes = page.locator("#main-view-changes");
  await expect(changes.getByRole("tab", { name: "未暂存 (1)" })).toBeVisible();
  await expect(changes.getByText("Git 变更 (1)")).toBeVisible();
  await expect(changes.getByRole("button", { name: /^src\/lib\/format\.ts/ })).toBeVisible();
});

test("Shift+Tab toggles plan mode while composer input is focused", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const ta = composer(page);
  await ta.focus();
  await expect(ta).toHaveAttribute("data-placeholder", /输入内容|Type a message/i);

  await page.keyboard.press("Shift+Tab");
  await expect(ta).toHaveAttribute("data-placeholder", /计划模式|Plan mode/i);
  await expect(ta).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(ta).toHaveAttribute("data-placeholder", /输入内容|Type a message/i);
});

test("double-clicking terminal tab opens inline rename input without native prompt", async ({ page }) => {
  let nativeDialogFired = false;
  page.on("dialog", async (dialog) => {
    nativeDialogFired = true;
    await dialog.dismiss();
  });

  await open(page, "scenario=session&theme=dark");
  await openMainView(page, /^终端$|^Terminal$/);
  const termTab = page
    .getByRole("tablist", { name: /^终端$|^Terminal$/ })
    .getByRole("tab")
    .first();
  await expect(termTab).toBeVisible();
  await termTab.dblclick();

  const renameInput = page.getByRole("textbox", { name: /重命名终端标签|Rename terminal tab/i });
  await expect(renameInput).toBeVisible();
  await expect(renameInput).toBeFocused();
  await renameInput.fill("Build Shell");
  await renameInput.press("Enter");

  await expect(renameInput).toBeHidden();
  await expect(page.getByText("Build Shell")).toBeVisible();
  expect(nativeDialogFired).toBe(false);
});

test("in-app prompt and confirm dialogs replace native window.prompt/confirm", async ({ page }) => {
  let nativeDialogFired = false;
  page.on("dialog", async (dialog) => {
    nativeDialogFired = true;
    await dialog.dismiss();
  });

  await open(page, "scenario=session&theme=dark");
  await composer(page).fill("/name");
  await composer(page).press("Escape");
  await composer(page).press("Enter");

  const promptDialog = page.getByRole("dialog", { name: /重命名会话|Rename session/i });
  await expect(promptDialog).toBeVisible();
  const promptInput = promptDialog.getByRole("textbox");
  await expect(promptInput).toBeFocused();
  await promptInput.fill("自定义名称会话");
  await promptInput.press("Enter");

  await expect(promptDialog).toBeHidden();
  const titlebar = page.locator("[data-titlebar-chrome]");
  const renamed = titlebar.getByRole("tab", { name: "自定义名称会话", exact: true, selected: true });
  await expect(renamed).toBeVisible();
  await expect(renamed).toHaveText("自定义名称会话");

  const workspace = page.locator("aside").first().getByRole("button", { name: "pragent-sample", exact: true });
  const workspaceMore = workspace.locator("xpath=..").getByRole("button", { name: "更多工作区操作" });
  await workspaceMore.click();
  await page.getByRole("menuitem", { name: /删除工作区|Delete workspace/i }).click();
  const confirmDialog = page.getByRole("alertdialog", { name: /删除工作区|Delete workspace/i });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog.getByRole("button", { name: /取消|Cancel/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmDialog).toBeHidden();
  await expect(workspaceMore).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "命令面板" })).toBeVisible();
  expect(nativeDialogFired).toBe(false);
});

test("a delayed session reload keeps the newer thinking level", async ({ page }) => {
  const releaseReload = await holdCompletedTurnReload(page, "测试命令标题");
  const modelBtn = page.getByRole("button", { name: /Mock Sonnet/i }).first();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("中");
  await expect(page.getByText("已找到代理相关定义。", { exact: true })).toHaveCount(0);

  await page.keyboard.press("Control+Shift+E");
  const effortMenu = page.getByRole("menu").last();
  await effortMenu.getByRole("menuitemradio", { name: "极高", exact: true }).click();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("极高");

  await releaseReload();
  await expect(page.getByText("已找到代理相关定义。", { exact: true })).toBeVisible();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("极高");
});

test("clicking a collapsed non-active workspace expands it on the first click", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside.bg-sidebar").first();
  const otherWsBtn = sidebar.getByRole("button", { name: /another-repo/ }).first();
  await expect(otherWsBtn).toHaveAttribute("aria-expanded", "false");

  await otherWsBtn.click();
  await expect(otherWsBtn).toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.getByText("排查终端乱码")).toBeVisible();

  await otherWsBtn.click();
  await expect(otherWsBtn).toHaveAttribute("aria-expanded", "false");
});

test("tool rows display live action verbs without redundant status bar above composer", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&speed=slow");
  await composer(page).fill("检查一下工具状态文案");
  await composer(page).press("Enter");

  await expect(page.getByText(/正在读取|Reading/i).first()).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText(/执行工具:|Running tool:/i)).toHaveCount(0);
  await expect(page.getByText(/等待模型响应|Waiting for model/i)).toHaveCount(0);
  await waitForRunsToFinish(page);
});

test("new session inherits previous session model and thinking level", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const modelBtn = page.getByRole("button", { name: /Mock Sonnet/i }).first();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("中");

  await page.keyboard.press("Control+Shift+E");
  const effortMenu = page.getByRole("menu").last();
  await effortMenu.getByRole("menuitemradio", { name: "极高", exact: true }).click();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("极高");

  await page.getByTestId("sidebar-top-actions").getByRole("button", { name: "新建会话", exact: true }).click();
  await expect(page.locator(".ui-hero-aura")).toBeVisible();
  await expect(modelBtn.locator(".pragent-model-effort")).toHaveText("极高");
});

test("titlebar branch pill shows aggregate Git line counts without a per-file panel", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const branchPill = page.getByRole("button", {
    name: /点击在变更视图查看当前分支改动|View current branch changes/i,
  });
  await expect(branchPill).toBeVisible();
  await expect(branchPill).toContainText("+4");
  await expect(branchPill).toContainText("-2");

  await expect(page.locator("#main-view-changes")).toBeHidden();
  await branchPill.click();
  await expect(page.getByTestId("changes-diff-pane")).toBeVisible();
  await expect(composer(page)).toBeHidden();
});

test("GitHub updater auto-downloads, waits for confirmation, and replaces superseded versions", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&update=available");
  const readyPill = page.getByRole("button", { name: /确认更新|Confirm Update/i }).first();
  await expect(readyPill).toBeVisible({ timeout: 15_000 });
  const sidebar = page.locator("aside").first();
  await expect(
    sidebar.getByRole("button", { name: /更新就绪|Update ready|确认更新|Confirm Update|有新版本|New version/i })
  ).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.updateDownloadedVersion)).toBe("0.3.3");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? [])).not.toContain("app_install_update");

  await readyPill.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/更新已就绪，等待确认|Update ready — waiting for confirmation/i)).toBeVisible();
  await expect(dialog.getByText(/Improved auto-updater progress modal/i)).toBeVisible();
  await expect(dialog.getByRole("button", { name: /立即重启更新|Restart & Update/i })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /下载并安装|Download & Install/i })).toHaveCount(0);

  // A newer release appears while the previous package is waiting for confirmation.
  await page.evaluate(() => {
    window.__PRAGENT_MOCK__!.updateVersion = "0.3.4";
  });
  await page.evaluate(async () => {
    const { useUpdateStore } = await import("/src/stores/useUpdateStore.ts");
    await useUpdateStore.getState().checkForUpdates(false);
  });
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { useUpdateStore } = await import("/src/stores/useUpdateStore.ts");
          return useUpdateStore.getState().downloadedVersion;
        }),
      { timeout: 15_000 }
    )
    .toBe("0.3.4");
  await expect(dialog.getByText(/v0\.3\.2 → v0\.3\.4/)).toBeVisible();

  await dialog.getByRole("button", { name: /立即重启更新|Restart & Update/i }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.updateInstalledVersion))
    .toBe("0.3.4");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? [])).toEqual(
    expect.arrayContaining(["app_install_update", "app_relaunch"])
  );
});

test("saves a fresh archive before the update installer replaces the process", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&update=available");
  const sidebar = page.locator("aside").first();
  const row = sidebar.locator("[data-session-row]").filter({ hasText: "长会话压力测试" }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: "归档会话", exact: true }).click();
  await expect(row).toHaveCount(0);

  const readyPill = page.getByRole("button", { name: /确认更新|Confirm Update/i }).first();
  await expect(readyPill).toBeVisible({ timeout: 15_000 });
  await readyPill.click();
  await page.getByRole("dialog").getByRole("button", { name: /立即重启更新|Restart & Update/i }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.updateInstalledVersion))
    .toBe("0.3.3");

  const stored = await page.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem("pragent-mock-ui-prefs")!);
    const calls = window.__PRAGENT_MOCK__?.calls ?? [];
    return {
      archived: prefs.archivedSessionIds.length,
      savedBeforeInstall:
        calls.lastIndexOf("config_save_ui_prefs") < calls.indexOf("app_install_update"),
    };
  });
  expect(stored.archived).toBe(1);
  expect(stored.savedBeforeInstall).toBe(true);
});

test("keeps the cached update installable when a newer download fails", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&update=available");
  await expect(page.getByRole("button", { name: /确认更新|Confirm Update/i }).first()).toBeVisible({
    timeout: 15_000,
  });

  await page.evaluate(() => {
    window.__PRAGENT_MOCK__!.updateVersion = "0.3.4";
    window.__PRAGENT_MOCK__!.downloadFailureVersion = "0.3.4";
  });
  await page.evaluate(async () => {
    const { useUpdateStore } = await import("/src/stores/useUpdateStore.ts");
    await useUpdateStore.getState().checkForUpdates(false);
  });

  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { useUpdateStore } = await import("/src/stores/useUpdateStore.ts");
        return useUpdateStore.getState().status;
      })
    )
    .toBe("error");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.updateDownloadedVersion)).toBe("0.3.3");

  await page.getByRole("button", { name: /更新失败|Update failed/i }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: /重新下载|Download Again/i })).toBeVisible();
  await dialog
    .getByRole("button", { name: /安装已下载的 v0\.3\.3|Install downloaded v0\.3\.3/i })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.updateInstalledVersion))
    .toBe("0.3.3");
});

test("Skills 列表可检索长描述和路径，编辑后回到原条目", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 650 });
  await open(page, "scenario=session&theme=light");
  const description = "适用于项目内的日期、时长和数字格式。".repeat(18) + "保留时区标识";
  await page.evaluate(async (description) => {
    const { api } = await import("/src/lib/tauri.ts");
    await api.skillsSave({ name: "regional-format", description, body: "", scope: "project" });
  }, description);
  await page.keyboard.press("Control+Comma");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "扩展能力", exact: true }).click();
  const search = dialog.getByRole("searchbox");
  const item = dialog.getByRole("listitem", { name: /regional-format/ });
  const details = item.getByRole("button", { name: /\/skill:regional-format/ });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(item.locator("p")).toHaveCSS("-webkit-line-clamp", "2");
  await search.fill("时区标识");
  await expect(item.locator("mark")).toHaveText("时区标识");
  await dialog.getByRole("button", { name: /^全局/ }).click();
  await expect(dialog.getByText("未找到匹配的 Skill")).toBeVisible();
  await dialog.getByRole("button", { name: "清除筛选" }).click();
  await expect(search).toBeFocused();
  await search.fill(".pi/skills/");
  await expect(item.getByText(/regional-format\/SKILL\.md/)).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await details.press("Enter");
  await expect(item.getByText(description)).toBeVisible();
  await expect(item.getByText(/regional-format\/SKILL\.md/)).toBeVisible();
  const body = dialog.locator(".pragent-settings-scroll");
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const edit = item.getByRole("button", { name: "编辑 regional-format" });
  await edit.click();
  const field = dialog.getByRole("textbox", { name: "触发描述" });
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await expect(field).toHaveValue(description);
  await field.press("Escape");
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport();

  await edit.click();
  await field.fill("日期与时间\n保留时区标识");
  await field.press("Escape");
  const discard = page.getByRole("alertdialog");
  await discard.getByRole("button", { name: "取消" }).click();
  await expect(field).toHaveValue("日期与时间\n保留时区标识");
  await dialog.getByRole("button", { name: "保存 Skill" }).click();
  await expect(item.getByText("日期与时间 保留时区标识")).toBeVisible();
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport();
});

test("Settings Skills management toggles, creates, imports from other agents, and deletes", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "扩展能力", exact: true }).click();

  await expect(dialog.getByText("/skill:code-review")).toBeVisible();
  await expect(dialog.getByText("/skill:format-helper")).toBeVisible();

  // Toggle disable / enable
  const firstRowToggle = dialog.getByRole("switch").first();
  await expect(firstRowToggle).toBeChecked();
  await firstRowToggle.click();
  await expect(firstRowToggle).not.toBeChecked();
  await expect(dialog.getByText(/已禁用|Disabled/i)).toBeVisible();
  await firstRowToggle.click();
  await expect(firstRowToggle).toBeChecked();

  // Import from other Agents (Claude Code)
  await dialog.getByRole("button", { name: /导入 Skills|Import Skills/i }).click();
  await expect(dialog.getByText("Claude Code", { exact: true })).toBeVisible();
  await expect(dialog.getByText("claude-commit")).toBeVisible();
  await dialog.getByRole("button", { name: /导入所选|Import Selected/i }).click();
  await expect(dialog.getByText("/skill:claude-commit")).toBeVisible();

  // Add new custom skill
  await dialog.getByRole("button", { name: /添加 Skill|Add Skill/i }).click();
  await dialog.getByPlaceholder(/code-reviewer/i).fill("perf-check");
  await dialog.getByPlaceholder(/适用场景|should load/i).fill("Check N+1 queries and hot loops");
  await dialog.getByRole("button", { name: /保存 Skill|Save Skill/i }).click();
  await expect(dialog.getByText("/skill:perf-check")).toBeVisible();

  // Delete created skill via appConfirm
  await dialog.getByRole("button", { name: /删除 perf-check|Delete perf-check/i }).click();
  const confirmDlg = page.getByRole("alertdialog");
  await expect(confirmDlg).toContainText("perf-check/SKILL.md");
  await expect(confirmDlg).toContainText(/目录内的脚本和其他文件|scripts and other files/i);
  await confirmDlg.getByRole("button", { name: /^(删除|Delete)$/i }).click();
  await expect(dialog.getByText("/skill:perf-check")).toHaveCount(0);
});

test("Settings Agent shell selector prioritizes PowerShell 7 and supports preset/custom shell", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();

  const shellSelect = dialog.getByRole("combobox", { name: /命令执行工具|Command Execution Shell/i });
  await expect(shellSelect).toBeVisible();
  await expect(shellSelect).toContainText(/PowerShell 7 \(pwsh\)/);

  await pickOption(page, shellSelect, "git-bash");
  await expect(shellSelect).toHaveAttribute("data-value", "git-bash");

  await pickOption(page, shellSelect, "__custom__");
  const customInput = dialog.getByRole("textbox", { name: /自定义工具路径|Custom executable path/i });
  await expect(customInput).toBeVisible();
  await customInput.fill("D:\\tools\\nu.exe");
  await customInput.blur();
  await expect(customInput).toHaveValue("D:\\tools\\nu.exe");
  await expect(dialog.getByText(/enabledModels/)).toHaveCount(0);
  await expect(dialog.getByText(/defaultTools/)).toHaveCount(0);
});

test("Right-click context menu is disabled by default and toggleable in Settings", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  const dispatchContextMenu = async () =>
    page.evaluate(() => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    });

  // Disabled by default -> defaultPrevented === true
  expect(await dispatchContextMenu()).toBe(true);

  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /通用|General/i }).click();
  await expect(dialog.getByRole("switch", { name: /启用鼠标右键菜单|Enable Right-Click Context Menu/i })).toHaveCount(0);
  expect(await dispatchContextMenu()).toBe(true);
});

test("用量统计保留未定价说明，不显示预算", async ({ page }) => {
  await open(page, "scenario=session&usageUnpriced");
  await page.getByRole("button", { name: "应用工具" }).press("Enter");
  await page.getByRole("menuitem", { name: "用量统计", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/部分模型未定价/)).toContainText("local/unpriced-model");
  await expect(dialog.getByText(/预算/)).toHaveCount(0);
});

test("Settings usage dashboard renders activity, models, and token breakdown", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  await page.getByRole("button", { name: "应用工具" }).click();
  await page.getByRole("menuitem", { name: /^用量统计$|^Usage$/i }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/活跃热力图|Activity Heatmap/i)).toHaveCount(0);
  await expect(dialog.getByText(/^(模型分布|Model Distribution)$/i)).toBeVisible();
  await expect(dialog.getByText(/^(模型明细|Model Ledger)$/i)).toBeVisible();
  await expect(dialog.getByText(/Token 统计|Token Breakdown/i)).toBeVisible();
  await expect(dialog.getByText("41.9 亿").first()).toBeVisible();
  await expect(dialog.getByRole("table").getByText("deepseek-v4.1-flash")).toBeVisible();

  await dialog.getByRole("button", { name: /占比|Share/i }).click();
  await expect(dialog.getByText("100%")).toBeVisible();
  await dialog.getByRole("button", { name: /按日|Day/i }).click();
  await expect(dialog.getByText("11/28")).toBeVisible();

  // Verify clicking a model legend chip isolates its trend and exposes clear-filter control
  await dialog.getByRole("button", { name: /gpt-6\.2-sol/i }).first().click();
  await expect(dialog.getByRole("button", { name: /清除筛选|Clear filter/i })).toBeVisible();
  await dialog.getByRole("button", { name: /清除筛选|Clear filter/i }).click();

  // Verify refresh button clears top-right close button
  const refreshBox = await dialog.getByRole("button", { name: /刷新|Refresh/i }).boundingBox();
  const closeBox = await dialog.getByRole("button", { name: /关闭|Close|Dismiss/i }).boundingBox();
  expect(refreshBox).not.toBeNull();
  expect(closeBox).not.toBeNull();
  expect(refreshBox!.x + refreshBox!.width).toBeLessThanOrEqual(closeBox!.x);
});

test("Settings Agent tab configures multi-engine Web Search and runs connectivity test", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();

  const searchSwitch = dialog.getByRole("switch", { name: /联网搜索|Web Search & Fetch/i });
  const expand = dialog.getByRole("button", { name: /连接设置|Connection settings/i });
  const collapse = dialog.getByRole("button", { name: /连接设置|Connection settings/i });
  const engineSelect = dialog.getByRole("combobox", { name: /默认搜索引擎|Default Search Engine/i });
  await expect(searchSwitch).toBeChecked();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(engineSelect).toBeVisible();

  await searchSwitch.click();
  await expect(searchSwitch).not.toBeChecked();
  await expect(engineSelect).toBeDisabled();
  await searchSwitch.click();
  await expect(searchSwitch).toBeChecked();
  await expect(engineSelect).toBeVisible();

  await expand.focus();
  await expect(expand).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(searchSwitch).toBeChecked();
  await pickOption(page, engineSelect, "bocha");
  await expect(engineSelect).toHaveAttribute("data-value", "bocha");

  const testSearch = dialog.getByRole("button", { name: /测试搜索|Test Search/i });
  await testSearch.click();
  await expect(dialog.getByRole("status").filter({ hasText: /连接成功|Connected via/i })).toBeVisible();

  const keyDraft = dialog.getByPlaceholder(/输入 API Key|Enter API key/i);
  await keyDraft.fill("bad-key");
  await testSearch.click();
  const failedReport = dialog.getByRole("status").filter({ hasText: /401/ });
  await expect(failedReport).toBeVisible();

  await collapse.click();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(searchSwitch).toBeChecked();
  await expect(engineSelect).toBeVisible();
  await expect(failedReport).toBeHidden();

  await expand.click();
  await expect(engineSelect).toHaveAttribute("data-value", "bocha");
  await expect(keyDraft).toHaveValue("bad-key");
  await expect(failedReport).toBeVisible();
});

test("Settings Agent tab configures the auto-background threshold", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");

  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();

  const autoBgSelect = dialog.getByRole("combobox", { name: /命令转后台等待时间|Auto-background long foreground commands/i });
  await expect(autoBgSelect).toBeVisible();
  await expect(autoBgSelect).toHaveAttribute("data-value", "60");
  await pickOption(page, autoBgSelect, "5");
  await expect(autoBgSelect).toHaveAttribute("data-value", "5");
});

test("Agent settings use a percentage auto-compaction threshold without a toggle", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /上下文压缩|Context compaction/i }).click();

  await expect(settings.getByText(/自动上下文压缩|Auto-Compaction/i)).toHaveCount(0);

  const threshold = settings.getByLabel(/自动压缩阈值|Auto-compaction threshold/i);
  await expect(threshold).toHaveValue("90");
  await expect(
    settings.getByLabel(/保留最近对话 Token 数|Keep recent conversation tokens/i)
  ).toHaveCount(0);
  await expect(
    settings.getByLabel(/目标模式最大续跑轮数|Max goal continuation rounds/i)
  ).toHaveCount(0);
  await expect(settings.getByText(/reserveTokens|keepRecentTokens|defaultMaxGoalRounds/)).toHaveCount(0);

  await threshold.fill("75");
  await threshold.blur();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const ipc = (window as unknown as {
          __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").PiSettings> };
        }).__TAURI_INTERNALS__;
        return (
          (await ipc.invoke("config_get_state")) as unknown as {
            globalSettings: { compaction?: { thresholdPercent?: number } };
          }
        ).globalSettings.compaction?.thresholdPercent;
      })
    )
    .toBe(75);
});

test("模型选择器的键盘导航只移动焦点，确认后才切换模型", async ({ page }) => {
  await open(page, "scenario=session&computerUseModels&fingerprintModels");
  const trigger = page.locator(".pragent-model-trigger");
  const list = page.getByRole("menu", { name: "模型", exact: true });
  const rows = list.getByRole("menuitemradio");
  await trigger.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  await expect(rows.first()).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(list).toBeHidden();
  expect(await callCount(page, "agent_set_model")).toBe(0);
  expect(await callCount(page, "test_model_fingerprint")).toBe(0);

  await trigger.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(trigger).toContainText("Mock Text");
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 360, height: 420 });
  await trigger.click();
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("slider", { name: "推理等级" })).toHaveCount(0);
});

test("模型选择器悬停不弹窗也不抢草稿焦点，点开后移出仍可调节刻度", async ({ page }) => {
  await open(page, "scenario=session&computerUseModels");
  const trigger = page.locator(".pragent-model-trigger");
  const slider = page.getByRole("slider", { name: "推理等级" });
  await composer(page).fill("草稿");
  await trigger.hover();
  // 覆盖移入即打开的菜单和稍后才出现的快捷键提示。
  await page.waitForTimeout(350);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".pragent-model-popover")).toHaveCount(0);
  await expect(page.getByRole("tooltip").filter({ hasText: "Ctrl+Shift+I" })).toBeHidden();
  await expect(composer(page)).toBeFocused();
  await page.keyboard.press("2");
  await page.keyboard.press("ArrowLeft");
  await expect(composer(page)).toContainText("2");
  await expect(slider).toBeHidden();

  await trigger.click();
  await expect(slider).toHaveAttribute("aria-valuetext", "中");
  await trigger.click();
  await expect(slider).toBeHidden();
  await trigger.click();
  await page.mouse.move(0, 0);
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "极高");
  await slider.press("ArrowDown");
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "关闭");
  await composer(page).click({ position: { x: 12, y: 12 } });
  await expect(slider).toBeHidden();
  await expect(composer(page)).toBeFocused();
});

test("reasoning slider keeps xhigh and max as distinct selectable stops when both are configured", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();

  await editor.getByRole("button", { name: /添加下一档（xhigh）/ }).click();
  await expect(editor.getByRole("combobox", { name: "档位 3" })).toHaveAttribute("data-value", "xhigh");
  await editor.getByRole("button", { name: /添加下一档（max）/ }).click();
  await expect(editor.getByRole("combobox", { name: "档位 4" })).toHaveAttribute("data-value", "max");

  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toBeHidden();

  const trigger = page.getByRole("button", { name: /Mock Sonnet/ });
  await trigger.click();

  const effort = page.getByRole("group", { name: "推理等级", exact: true });
  const slider = effort.getByRole("slider", { name: "推理等级" });
  await expect(slider).toHaveAttribute("aria-valuemax", "4");
  await expect(slider.getByRole("menuitemradio")).toHaveCount(0);
  const xhighStop = effort.getByRole("menuitemradio", { name: "极高", exact: true });
  const maxStop = effort.getByRole("menuitemradio", { name: "满血", exact: true });
  await expect(xhighStop).toBeVisible();
  await expect(maxStop).toBeVisible();

  await maxStop.click();
  await expect(slider).toHaveAttribute("aria-valuetext", "满血");
  await expect(maxStop).toHaveAttribute("aria-checked", "true");
  await expect(xhighStop).toHaveAttribute("aria-checked", "false");
  await expect(trigger.locator(".pragent-model-effort")).toHaveText("满血");

  await xhighStop.click();
  await expect(slider).toHaveAttribute("aria-valuetext", "极高");
  await expect(xhighStop).toHaveAttribute("aria-checked", "true");
  await expect(maxStop).toHaveAttribute("aria-checked", "false");
  await expect(trigger.locator(".pragent-model-effort")).toHaveText("极高");
});

test("reasoning clicks and drags select the same stop just beyond the first midpoint", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.getByRole("button", { name: /Mock Sonnet/ }).click();
  const effort = page.getByRole("group", { name: "推理等级" });
  const slider = effort.getByRole("slider");
  const fill = effort.locator(".pragent-effort-rail-fill");
  // 两端的装饰圆点向内偏移，实际档位按轨道全宽等分。
  await effort.getByRole("menuitemradio", { name: "关闭", exact: true }).hover();
  const rail = (await effort.locator(".pragent-effort-rail").boundingBox())!;
  const intervals = Number(await slider.getAttribute("aria-valuemax"));
  const x = rail.x + rail.width / intervals / 2 + 3;
  const y = rail.y + rail.height / 2;
  await page.mouse.click(x, y);
  await expect(slider).toHaveAttribute("aria-valuetext", "最低");
  await page.mouse.click(rail.x, y);
  await expect(slider).toHaveAttribute("aria-valuetext", "关闭");
  await expect(fill).toHaveCSS("width", "0px");
  await page.mouse.down();
  await expect(fill).toHaveCSS("width", "0px");
  await page.mouse.move(x, y, { steps: 6 });
  await expect(slider).toHaveAttribute("aria-valuetext", "最低");
  await page.mouse.move(rail.x, y);
  await expect(slider).toHaveAttribute("aria-valuetext", "关闭");
  await expect(fill).toHaveCSS("width", "0px");
  await page.mouse.move(x, y);
  await page.mouse.up();
  await expect(slider).toHaveAttribute("aria-valuetext", "最低");
});

test("reasoning thumb follows small moves even when the pointer leaves the track", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  await page.getByRole("button", { name: /Mock Sonnet/ }).click();
  const effort = page.getByRole("group", { name: "推理等级" });
  const slider = effort.getByRole("slider");
  const thumb = effort.locator(".pragent-effort-thumb");
  await expect(slider).toHaveAttribute("aria-valuetext", "中");
  const before = await callCount(page, "agent_set_thinking");
  const start = (await thumb.boundingBox())!;
  const x = start.x + start.width / 2;
  const y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();

  for (const [dx, dy] of [[12, -32], [20, 0]]) {
    await page.mouse.move(x + dx, y + dy);
    const box = (await thumb.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - (x + dx))).toBeLessThanOrEqual(1);
    await expect(slider).toHaveAttribute("aria-valuetext", "中");
  }
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(effort).toBeHidden();
  expect(await callCount(page, "agent_set_thinking")).toBe(before);
});

test("reasoning slider keeps the snapped tier while a single save is pending", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  const trigger = page.getByRole("button", { name: /Mock Sonnet/ });
  await trigger.click();
  const effort = page.getByRole("group", { name: "推理等级" });
  const slider = effort.getByRole("slider");
  const thumb = effort.locator(".pragent-effort-thumb");
  const start = (await thumb.boundingBox())!;
  const high = (await effort.getByRole("menuitemradio", { name: "高", exact: true }).boundingBox())!;
  const stopX = high.x + high.width / 2;
  const y = start.y + start.height / 2;
  const before = await callCount(page, "agent_set_thinking");
  const save = await holdNextIpcResponse(page, "agent_set_thinking");

  await page.mouse.move(start.x + start.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(stopX - 10, y, { steps: 4 });
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  expect(await callCount(page, "agent_set_thinking")).toBe(before);
  await page.mouse.up();

  await save.waitForCapture();
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  // 提交值必须立即锁定。松手后允许滑块从指针位置吸附，但不能回弹到旧档位或等保存完成。
  const offsets = await thumb.evaluate(async (el) => {
    const stop = el.closest(".pragent-effort-rail")!.querySelectorAll(".pragent-effort-stop")[Number(
      el.parentElement!.querySelector('[role="slider"]')!.getAttribute("aria-valuenow")
    )];
    const positions: number[] = [];
    const start = performance.now();
    do {
      const target = stop.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      positions.push(target.x + target.width / 2 - (box.x + box.width / 2));
      await new Promise(requestAnimationFrame);
    } while (performance.now() - start < 400);
    return positions;
  });
  expect(Math.max(...offsets.map(Math.abs))).toBeLessThanOrEqual(11);
  expect(Math.abs(offsets.at(-1)!)).toBeLessThanOrEqual(1);
  await expect(trigger.locator(".pragent-model-effort")).toHaveText("高");
  await save.release();
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  expect(await callCount(page, "agent_set_thinking")).toBe(before + 1);
});

test("the streaming thinking preview collapses smoothly instead of snapping", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&speed=slow");
  await composer(page).fill("长思考：思考结束后预览应该平滑收起而不是瞬移");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  await page.waitForFunction(
    () => {
      const inner = document.querySelector(".dsh-thinking-scroll");
      const block = inner?.closest(".dsh-collapse") as HTMLElement | null;
      return Boolean(block && block.dataset.open === "true" && block.getBoundingClientRect().height > 60);
    },
    undefined,
    { timeout: 60_000 }
  );

  // Sample the block height while it flips from expanded to collapsed. An instant
  // unmount (the old behaviour) produced a single jump from full height to zero.
  const heights = await page.evaluate(async () => {
    const findBlock = () => {
      const inner = document.querySelector(".dsh-thinking-scroll");
      return (inner?.closest(".dsh-collapse") as HTMLElement | null) ?? null;
    };
    const preview = findBlock()!;
    let finished = false;
    preview.addEventListener("transitionend", (event) => {
      if (event.target === preview && event.propertyName === "grid-template-rows") finished = true;
    });
    const closed: number[] = [];
    let expanded: number | null = null;
    const deadline = performance.now() + 60_000;
    let closedAt = 0;
    while (performance.now() < deadline) {
      const block = findBlock();
      if (!block) break;
      const h = Math.round(block.getBoundingClientRect().height);
      if (block.dataset.open === "true") {
        expanded = h;
      } else {
        if (closedAt === 0) closedAt = performance.now();
        closed.push(h);
        if (performance.now() - closedAt > 400) break;
      }
      await new Promise((r) => requestAnimationFrame(r));
    }
    return { expanded, closed, finished };
  });

  expect(heights.closed.length).toBeGreaterThan(2);
  const start = heights.expanded ?? heights.closed[0] ?? 0;
  const intermediate = heights.closed.filter((h) => h > 2 && h < start - 4);
  expect(intermediate.length).toBeGreaterThan(1);
  expect(heights.closed[heights.closed.length - 1]).toBeLessThan(4);
  expect(heights.finished, JSON.stringify(heights)).toBe(true);
  await expect(page.locator(".dsh-thinking-scroll")).toHaveCount(0);
});

test("an automatic collapse above the reading position does not move the text", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");

  // Expand a completed turn's process block (an explicit click), then park the
  // scroller so the answer paragraph below it is the text being read.
  const parked = await page.evaluate(() => {
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>("[data-turn-id] button[aria-expanded]")
    );
    const button = buttons.find(
      (b) => /已完成|Completed/.test(b.textContent ?? "") && b.getAttribute("aria-expanded") !== "true"
    );
    if (!button) return null;
    button.click();
    let scroller: HTMLElement | null = document.querySelector("[data-turn-id]");
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
    return scroller ? { ok: true } : null;
  });
  expect(parked).not.toBeNull();
  await page.waitForTimeout(500);

  const anchored = await page.evaluate(() => {
    let scroller: HTMLElement | null = document.querySelector("[data-turn-id]");
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
    if (!scroller) return null;
    const collapse = Array.from(
      document.querySelectorAll<HTMLElement>(".dsh-collapse[data-open='true']")
    ).find((c) => c.getBoundingClientRect().height > 20);
    if (!collapse) return null;
    const offset =
      collapse.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, offset - 40);
    return { ok: true };
  });
  expect(anchored).not.toBeNull();
  await page.waitForTimeout(400);

  const before = await page.evaluate(() => {
    let scroller: HTMLElement | null = document.querySelector("[data-turn-id]");
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
    if (!scroller) return null;
    const top = scroller.getBoundingClientRect().top;
    for (const p of Array.from(document.querySelectorAll<HTMLElement>(".prose-dsh p"))) {
      const rect = p.getBoundingClientRect();
      if (rect.height > 8 && rect.top >= top + 10 && rect.bottom <= top + scroller.clientHeight) {
        (window as unknown as { __anchorP?: HTMLElement }).__anchorP = p;
        return { top: rect.top, scrollTop: scroller.scrollTop };
      }
    }
    return null;
  });
  expect(before).not.toBeNull();

  // Flip the block closed without a user click: this is the path the thinking
  // preview takes when it finishes on its own.
  const collapsedHeight = await page.evaluate(() => {
    const target = Array.from(
      document.querySelectorAll<HTMLElement>(".dsh-collapse[data-open='true']")
    ).find((c) => c.getBoundingClientRect().height > 20);
    if (!target) return 0;
    const height = Math.round(target.getBoundingClientRect().height);
    target.setAttribute("data-open", "false");
    return height;
  });
  expect(collapsedHeight).toBeGreaterThan(20);
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => {
    let scroller: HTMLElement | null = document.querySelector("[data-turn-id]");
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
    const anchor = (window as unknown as { __anchorP?: HTMLElement }).__anchorP;
    if (!anchor || !scroller) return null;
    return { top: anchor.getBoundingClientRect().top, scrollTop: scroller.scrollTop };
  });
  expect(after).not.toBeNull();
  if (!before || !after) return;
  // The paragraph keeps its screen position; the scroll offset absorbs the collapse.
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
  expect(after.scrollTop).toBeLessThan(before.scrollTop);
});

test("small upward scroll via keyboard or scrollbar mid-stream is not yanked back to bottom", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await composer(page).fill("再检查下一个模块");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  await page.waitForTimeout(400);

  // Move scrollTop up by 36px (inside the 64px auto-stick slack) without a wheel event,
  // simulating a small scrollbar drag / trackpad nudge.
  const nudged = await page.evaluate(() => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) return null;
    el.scrollTop = Math.max(0, el.scrollTop - 36);
    return { scrollTop: el.scrollTop };
  });
  expect(nudged).not.toBeNull();
  await page.waitForTimeout(1200);

  // Streaming continued, yet the reader's 36px upward hold must not be snapped back down.
  const metrics = await scrollMetrics(page);
  expect(metrics.scrollTop).toBeLessThanOrEqual(nudged!.scrollTop + 4);
  expect(metrics.distanceFromBottom).toBeGreaterThanOrEqual(30);
  await waitForRunsToFinish(page);
});

test("manual toggle of a completed turn process group opens smoothly and keeps the clicked row put", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark");

  const clicked = await page.evaluate(() => {
    let scroller: HTMLElement | null = document.querySelector("[data-turn-id]");
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
    if (!scroller) return null;
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>("[data-turn-id] button[aria-expanded]")
    );
    const completedButtons = buttons.filter(
      (b) => /已完成|Completed/.test(b.textContent ?? "") && b.getAttribute("aria-expanded") !== "true"
    );
    const button = completedButtons[completedButtons.length - 1];
    if (!button) return null;
    const topInScroller =
      button.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, topInScroller - 120);
    return { beforeTop: button.getBoundingClientRect().top };
  });
  expect(clicked).not.toBeNull();
  await page.waitForTimeout(150);

  const result = await page.evaluate(async () => {
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>("[data-turn-id] button[aria-expanded]")
    );
    const completedButtons = buttons.filter(
      (b) => /已完成|Completed/.test(b.textContent ?? "") && b.getAttribute("aria-expanded") !== "true"
    );
    const button = completedButtons[completedButtons.length - 1];
    if (!button) return null;
    const turn = button.closest("[data-turn-id]");
    const beforeTop = button.getBoundingClientRect().top;
    button.click();
    const samples: number[] = [];
    const deadline = performance.now() + 400;
    while (performance.now() < deadline) {
      const collapse = turn?.querySelector<HTMLElement>(".dsh-collapse");
      if (collapse) samples.push(Math.round(collapse.getBoundingClientRect().height));
      await new Promise((r) => requestAnimationFrame(r));
    }
    return { beforeTop, afterTop: button.getBoundingClientRect().top, samples };
  });

  expect(result).not.toBeNull();
  if (!result) return;
  expect(Math.abs(result.afterTop - result.beforeTop)).toBeLessThanOrEqual(2);
  const maxH = Math.max(...result.samples);
  const intermediate = result.samples.filter((h) => h > 2 && h < maxH - 4);
  expect(intermediate.length).toBeGreaterThan(0);
});

test("workspaces in the left sidebar can be reordered by pointer dragging", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const groups = page.locator("[data-workspace-group]");
  await expect(groups).toHaveCount(2);

  const beforeOrder = await groups.evaluateAll((els) =>
    els.map((el) => el.getAttribute("data-workspace-group"))
  );
  const firstHeader = groups.nth(0).getByRole("button").first();
  const secondHeader = groups.nth(1).getByRole("button").first();
  const firstBox = await firstHeader.boundingBox();
  const secondBox = await secondHeader.boundingBox();
  expect(firstBox).not.toBeNull();
  expect(secondBox).not.toBeNull();

  // Drag the second workspace above the top half of the first workspace.
  await page.mouse.move(secondBox!.x + secondBox!.width / 2, secondBox!.y + secondBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(firstBox!.x + firstBox!.width / 2, firstBox!.y + 4, { steps: 10 });
  await page.mouse.up();

  await expect
    .poll(async () =>
      groups.evaluateAll((els) => els.map((el) => el.getAttribute("data-workspace-group")))
    )
    .toEqual([beforeOrder[1], beforeOrder[0]]);
});

test("long workspace folds sessions past the newest three until the user expands them", async ({ page }) => {
  await open(page, "scenario=session&theme=dark&sessions=many");

  const group = page.locator('div[data-workspace-group]').filter({ hasText: "pragent-sample" }).first();
  const rows = group.locator("[data-session-row]");
  const toggle = group.getByRole("button", { name: /显示其余 \d+ 个会话|Show \d+ older sessions/ });

  // The newest three are previewed; the open session is always kept visible on top of that.
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const collapsedCount = await rows.count();
  expect(collapsedCount).toBeGreaterThanOrEqual(3);
  expect(collapsedCount).toBeLessThan(12);
  await expect(group.locator('[data-session-row*="mock-session"]')).toBeVisible();

  await toggle.click();
  await expect(rows.first()).toBeVisible();
  await expect.poll(() => rows.count()).toBeGreaterThan(collapsedCount);
  const collapse = group.getByRole("button", { name: /收起较早的会话|Collapse older sessions/ });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");

  await collapse.click();
  await expect(rows).toHaveCount(collapsedCount);
});

test("send flight lifts an undistorted copy and always hands off to the real bubble", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await composer(page).fill("把这条消息平滑地飞进对话里");

  // Observe both phases before sending. Read the boxes in the same frame so the
  // bubble's landing scale cannot affect the in-flight size comparison.
  const bubbleSelector = '[data-turn-id^="pending-"] [data-user-bubble]';
  const ringSelector = '[data-send-flight-ring="true"]';
  const [flight, landing] = await Promise.all([
    page.waitForFunction((selector) => {
      const target = Array.from(document.querySelectorAll(selector)).at(-1);
      const ghosts = document.querySelectorAll("[data-send-flight-ghost]");
      const ribbons = document.querySelectorAll('[data-send-flight-ribbon="true"]');
      const [glow, line] = ribbons[0]?.querySelectorAll("path") ?? [];
      const path = line?.getAttribute("d");
      if (!target || !ghosts[0] || !path) return null;
      const sheen = ghosts[0].querySelector("[data-send-flight-sheen]");
      const mask = ribbons[0].querySelector("mask");
      const gradient = ribbons[0].querySelector("linearGradient");
      const ghostBox = ghosts[0].getBoundingClientRect();
      const bubbleBox = target.getBoundingClientRect();
      return {
        ghosts: ghosts.length,
        ribbons: ribbons.length,
        clip: [getComputedStyle(ghosts[0]).overflow, sheen && getComputedStyle(sheen).overflow],
        path,
        aligned: glow.getAttribute("d") === path,
        shaded: mask?.getAttribute("mask-type") === "alpha" &&
          line.getAttribute("mask") === `url(#${mask.id})` &&
          mask.querySelector("rect")?.getAttribute("fill") === `url(#${gradient?.id})`,
        widthDelta: Math.abs(ghostBox.width - bubbleBox.width),
        heightDelta: Math.abs(ghostBox.height - bubbleBox.height),
      };
    }, bubbleSelector, { timeout: 3_000 }),
    page.waitForFunction((selector) => document.querySelectorAll(selector).length, ringSelector, { timeout: 3_000 }),
    composer(page).press("Enter"),
  ]);
  const sample = await flight.jsonValue();
  expect(sample).toMatchObject({
    ghosts: 1, ribbons: 1, path: expect.stringMatching(/ Q /),
    aligned: true, shaded: true, clip: ["hidden", "visible"],
  });
  expect(sample!.widthDelta).toBeLessThanOrEqual(1);
  expect(sample!.heightDelta).toBeLessThanOrEqual(1);
  expect(await landing.jsonValue()).toBe(1);

  // The guide, sheen, and moving copy clean themselves up and leave the actual message visible.
  await expect(page.locator(ringSelector)).toHaveCount(0, { timeout: 3_000 });
  await expect(page.locator("[data-send-flight-ghost]")).toHaveCount(0);
  await expect(page.locator('[data-send-flight-ribbon="true"]')).toHaveCount(0);
  await expect(page.locator("[data-send-flight-sheen]")).toHaveCount(0);
  const bubble = page.locator(bubbleSelector).last();
  await expect(bubble).toBeVisible();
  await expect(bubble).toHaveCSS("opacity", "1");
});

test("stalled model shows the wait hint only after a long silence and clears on first token", async ({
  page,
}) => {
  // `waitStall` holds the model silent for 11.5s: past the 10s floor, before any output.
  await open(page, "scenario=session&theme=dark&waitStall=11500");
  const hint = page.getByText(/暂未响应|Slow response/);
  const status = page.getByRole("status").filter({ hasText: /正在处理|Working/ });

  await composer(page).fill("模型很久没有回应");
  await composer(page).press("Enter");

  // Early in the wait the badge must stay hidden...
  await page.waitForTimeout(4_000);
  await expect(hint).toHaveCount(0);
  // ...then appear once the silence is genuinely long.
  await expect(status).toBeVisible();
  await expect(hint).toBeVisible({ timeout: 10_000 });
  // The first token clears it again instead of leaving a stale warning behind.
  await expect(hint).toHaveCount(0, { timeout: 15_000 });
});


test("frameless titlebar drags from empty space while controls and popovers stay out", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  // 收起侧栏后用标题栏的最近会话菜单验证内嵌浮层的拖动边界。
  await page.getByRole("button", { name: /^收起侧边栏/ }).click();

  // Mirrors tauri's window/scripts/drag.js isDragRegion() so this fails if the titlebar
  // stops being a deep drag region or an inline popup forgets to opt out of dragging.
  const dragResolution = () =>
    page.evaluate(() => {
      const CLICKABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
      const INTERACTIVE_ROLES = new Set([
        "button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option",
      ]);
      const isClickable = (el: HTMLElement) =>
        CLICKABLE_TAGS.has(el.tagName) ||
        (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") ||
        (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1") ||
        INTERACTIVE_ROLES.has(el.getAttribute("role") ?? "");
      const drags = (start: Element) => {
        const path: Element[] = [];
        for (let node: Element | null = start; node; node = node.parentElement) path.push(node);
        for (const node of path) {
          if (!(node instanceof HTMLElement)) continue;
          const attr = node.getAttribute("data-tauri-drag-region");
          if (isClickable(node) && attr === null) return false;
          if (attr === null) continue;
          if (attr === "false") return false;
          if (attr === "deep") return true;
          return node === path[0];
        }
        return false;
      };
      const titlebar = document.querySelector('[data-tauri-drag-region="deep"]');
      if (!titlebar) return null;
      const spacer = titlebar.querySelector("[data-titlebar-spacer]")!.getBoundingClientRect();
      const blank = document.elementFromPoint(spacer.x + spacer.width / 2, spacer.y + spacer.height / 2);
      // Pick the menu trigger that is actually on screen: the titlebar also renders a
      // responsive history trigger that is hidden at desktop widths.
      const titleButton = Array.from(
        titlebar.querySelectorAll<HTMLButtonElement>("button[aria-haspopup='menu']")
      ).find((el) => el.getClientRects().length > 0);
      return {
        dragWidth: spacer.width,
        blank: blank ? drags(blank) : null,
        titleButton: titleButton ? drags(titleButton) : null,
      };
    });

  const first = await dragResolution();
  expect(first?.dragWidth).toBeGreaterThanOrEqual(32);
  expect(first?.blank).toBe(true);
  expect(first?.titleButton).toBe(false);

  // WebView2 handles the native caption before a mouse event can reach Tauri's drag.js.
  const titlebar = page.locator('[data-tauri-drag-region="deep"]');
  await expect(titlebar).toHaveCSS("app-region", "drag");
  const titleMenuButton = titlebar.locator('button[aria-haspopup="menu"]:visible').first();
  await expect(titleMenuButton).toHaveCSS("app-region", "no-drag");
  await expect(titlebar.getByRole("button", { name: /^(关闭|Close)$/ })).toHaveCSS("app-region", "no-drag");

  // Popovers rendered inside the titlebar must never turn their blank space into a drag handle.
  await titleMenuButton.click();
  const appMenu = page.locator('[role="menu"]:visible').first();
  await expect(appMenu).toBeVisible();
  await expect(appMenu).toHaveAttribute("data-tauri-drag-region", "false");

  await expect(appMenu).toHaveCSS("app-region", "no-drag");
  await page.keyboard.press("Escape");
  await expect(titleMenuButton).toBeFocused();

  await page.keyboard.press("Control+k");
  await expect(page.locator('[aria-modal="true"]')).toBeVisible();
  await expect(titlebar).toHaveCSS("app-region", "no-drag");
  await page.keyboard.press("Escape");
  await expect(titlebar).toHaveCSS("app-region", "drag");
});

test("titlebar dragging stays disabled until the last nested dialog closes", async ({ page }) => {
  await open(page, "scenario=session&theme=light");
  const titlebar = page.locator("[data-titlebar-chrome]");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await expect(editor).toBeVisible();
  await expect(titlebar).toHaveCSS("app-region", "no-drag");
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(settings).toBeVisible();
  await expect(titlebar).toHaveCSS("app-region", "no-drag");
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(titlebar).toHaveCSS("app-region", "drag");
});

test("progress rules opens as a built-in plugin page from its plugin card", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();

  await expect(
    settings.getByRole("navigation").getByRole("button", { name: /过程纪律|Progress rules/, exact: true })
  ).toHaveCount(0);
  await settings.getByRole("button", { name: "插件管理", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "过程纪律", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "打开插件页面 过程纪律", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "过程纪律", exact: true })).toBeVisible();
  await expect(settings.getByRole("region", { name: "Progress rules", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "过程纪律", exact: true })).toBeVisible();

  const progressCard = settings.getByRole("listitem").filter({ hasText: "pragent.progress-rules" });
  await settings.getByRole("switch", { name: "停用插件 过程纪律" }).click();
  await progressCard.click();
  await expect(settings.getByText("插件已停用。请启用插件后再查看此页面。", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();
  await settings.getByRole("switch", { name: "启用插件 过程纪律" }).click();
  await progressCard.click();
  await expect(settings.getByRole("region", { name: "Progress rules", exact: true })).toBeVisible();
});

test("switching across workspaces shows the target conversation, never the previous one", async ({
  page,
}) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside").first();

  // 校验行内代码和渲染后的整条消息，反引号只存在于 Markdown 源文中。
  const original = page.locator('[data-turn-id="u1"] [data-user-bubble]');
  const prompt = "formatDuration 处理负数和超过一分钟的时长都不对，帮我修一下并补测试。";
  await expect(original.locator("code")).toHaveText("formatDuration");
  await expect(original).toBeVisible();
  await expect(original).toContainText(prompt);

  // Expand another workspace and open one of its sessions.
  const otherWsBtn = sidebar.getByRole("button", { name: /another-repo/ }).first();
  if ((await otherWsBtn.getAttribute("aria-expanded")) === "false") {
    await otherWsBtn.click();
  }
  await sidebar.getByRole("button", { name: "排查终端乱码" }).click();

  // The previous conversation's transcript must be gone; the target's own content remains.
  await expect(page.locator("[data-user-bubble]").filter({ hasText: "处理负数和超过一分钟的时长都不对" })).toHaveCount(0);
  await expect(page.getByText("这是「排查终端乱码」的会话内容。")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "排查终端乱码" })).toHaveAttribute(
    "aria-current",
    "page"
  );

  // Switch back and forth once more to catch any cached-view bleed in either direction.
  // Leaving a workspace auto-collapses it, so expand it before clicking its session row.
  const homeWsBtn = sidebar.getByRole("button", { name: /pragent-sample/ }).first();
  if ((await homeWsBtn.getAttribute("aria-expanded")) === "false") {
    await homeWsBtn.click();
  }
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).click();
  await expect(page.getByText("这是「排查终端乱码」的会话内容。")).toHaveCount(0);
  await expect(original).toBeVisible();
  await expect(original).toContainText(prompt);
  await expect(original.locator("code")).toHaveText("formatDuration");
});

test("a running session stays visible in its workspace after the first prompt", async ({
  page,
}) => {
  await open(page, "scenario=session&theme=dark&speed=slow");
  const sidebar = page.locator("aside").first();

  // Create a session under the active workspace from its "+" action.
  await sidebar.getByRole("button", { name: "在此工作区新建会话" }).first().click();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("运行中的新会话必须留在工作区里");
  await composer.press("Enter");
  await expect(page.getByText("运行中的新会话必须留在工作区里").first()).toBeVisible();

  // Switch to a session in another workspace while the new one is still running.
  const otherWsBtn = sidebar.getByRole("button", { name: /another-repo/ }).first();
  if ((await otherWsBtn.getAttribute("aria-expanded")) === "false") {
    await otherWsBtn.click();
  }
  await sidebar.getByRole("button", { name: "排查终端乱码" }).click();

  // The running session must still be listed under its own workspace, with a spinner.
  const runningRow = sidebar.getByRole("button", { name: /运行中的新会话必须留在工作区里/ });
  await expect(runningRow).toBeVisible();
  const indicator = runningRow.getByRole("img", { name: "运行中", exact: true });
  const bar = indicator.locator(".pragent-running-bar").first();
  await expect(indicator).toBeVisible();
  await expect(indicator.locator(".pragent-running-bar")).toHaveCount(5);
  await expect(bar).toBeVisible();
  await expect(bar).toHaveCSS("animation-name", "pragent-wave-bar");
  await page.evaluate(() => document.documentElement.setAttribute("data-window-blur", "true"));
  await expect(bar).toHaveCSS("animation-play-state", "running");
  await expect(bar).toBeVisible();
});

test("aurora active running session keeps its indicator anchored outside the title button", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset: "aurora" }));
  });
  await open(page, "scenario=session&theme=light&speed=slow");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: "在此工作区新建会话" }).first().click();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("极光运行态指示条定位回归");
  await composer.press("Enter");
  const row = sidebar.locator('.pragent-session-row[data-active="true"][data-running="true"]').first();
  await expect(row).toBeVisible();
  const indicator = row.locator(".pragent-sidebar-indicator");
  await expect(indicator).toHaveCSS("position", "absolute");
  const [indBox, titleBox] = await Promise.all([
    indicator.boundingBox(),
    row.locator("button").first().boundingBox(),
  ]);
  expect(indBox && titleBox && indBox.x + indBox.width <= titleBox.x).toBe(true);
});

test("aurora smooths sparse 500ms bursts and mid-sized prose bursts across frames", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset: "aurora" }));
  });
  await open(page, "scenario=session&theme=light");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  const stream = await startFastStream(page);
  const result = await stream.evaluate(async (emit) => {
    const sample = async (selector: string, send: () => void, frames = 26) => {
      const el = () => document.querySelector(selector);
      const before = el()?.textContent?.length ?? 0;
      send();
      const deltas: number[] = [];
      for (let i = 0; i < frames; i++) {
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        deltas.push((el()?.textContent?.length ?? 0) - before);
      }
      return deltas;
    };
    // Warm up thinking cadence to ~500ms.
    emit({ type: "thinkingDelta", contentIndex: 0, delta: "开始思考。" });
    await new Promise((r) => setTimeout(r, 480));
    const thinkChunk = "正在核对密钥保存和读取路径的一致性，确保添加第二把密钥时不会覆盖默认密钥。".repeat(3);
    const thinkDeltas = await sample(
      '[data-thinking-streaming="true"] > div',
      () => emit({ type: "thinkingDelta", contentIndex: 0, delta: thinkChunk }),
      28
    );
    // Mid-sized 418-char prose burst should animate instead of dumping in frame 1.
    emit({ type: "textDelta", contentIndex: 1, delta: "结论如下：" });
    await new Promise((r) => setTimeout(r, 480));
    const proseChunk = "说明这一处保存逻辑忽略了第二个参数。".repeat(24);
    const proseDeltas = await sample(
      '[data-stream-answer="1"] .prose-dsh',
      () => emit({ type: "textDelta", contentIndex: 1, delta: proseChunk }),
      24
    );
    emit({ type: "messageEnd", entryId: "fast-reply", stopReason: "stop", api: "anthropic-messages", provider: "mock", modelId: "mock" });
    return { thinkLen: thinkChunk.length, thinkDeltas, proseLen: proseChunk.length, proseDeltas };
  });
  // First updated frame must show only a partial prefix, not the entire burst.
  const details = JSON.stringify(result);
  const firstThink = result.thinkDeltas.find((d) => d > 0) ?? 0;
  expect(firstThink, details).toBeGreaterThan(0);
  expect(firstThink, details).toBeLessThan(result.thinkLen);
  expect(new Set(result.thinkDeltas.filter((d) => d > 0)).size, details).toBeGreaterThan(8);
  const firstProse = result.proseDeltas.find((d) => d > 0) ?? 0;
  expect(firstProse, details).toBeGreaterThan(0);
  expect(firstProse, details).toBeLessThan(result.proseLen);
  expect(new Set(result.proseDeltas.filter((d) => d > 0)).size, details).toBeGreaterThan(8);
});

test("streaming thinking block keeps clearance above StickyRunningStatus and composer even after switching from a scrolled-up session", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "scenario=long&theme=dark&speed=slow");
  const sidebar = page.locator("aside").first();

  // Scroll up in the current session so autoStick becomes false before switching away.
  const turn = page.locator("[data-turn-id]").first();
  await turn.hover();
  await page.mouse.wheel(0, -1500);
  await expect(page.getByRole("button", { name: /^(回到底部|Scroll to bottom)$/i })).toBeVisible();

  // Switch to another session and then back: landing must reset autoStick and pin to bottom.
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(sidebar.getByRole("button", { name: /重构侧边栏分组/ })).toHaveAttribute(
    "aria-current",
    "page"
  );
  await sidebar.getByRole("button", { name: /长会话压力测试/ }).first().click();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);

  // Stream a long thinking block and assert clear vertical spacing above the floating status pill.
  await composer(page).fill("长思考：测试切换后思考块与输入框间距");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  await expect(page.locator(".dsh-thinking-scroll")).toBeVisible();
  const statusPill = page.locator('[role="status"][aria-live="polite"]').last();
  await expect(statusPill).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const streamTurn = document.querySelector<HTMLElement>('[data-stream-turn="true"]');
        const pills = document.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"]');
        const pill = pills[pills.length - 1];
        const composerBox = document.querySelector<HTMLElement>('[data-composer-input]')?.closest(".dsw-shadow-composer");
        if (!streamTurn || !pill || !composerBox) return -999;
        const turnRect = streamTurn.getBoundingClientRect();
        const pillRect = pill.getBoundingClientRect();
        const compRect = composerBox.getBoundingClientRect();
        if (turnRect.height < 40) return -999;
        return Math.min(pillRect.top - turnRect.bottom, compRect.top - turnRect.bottom);
      })
    )
    .toBeGreaterThanOrEqual(24);

  expect(await distanceFromBottom(page)).toBeLessThan(4);
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 60_000 }).toBe(0);
});

test("workspace open-in-app submenu lists the file manager first, then installed IDEs, and launches the selected IDE", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const sidebar = page.locator("aside").first();
  const workspace = sidebar.locator("[data-workspace-group]").filter({ has: page.locator("[data-session-row][data-active]") });
  await workspace.getByRole("button", { name: "更多工作区操作", exact: true }).click();
  const callsBefore = (await probe(page)).calls.length;

  await expect(page.getByRole("menuitem", { name: "工作重命名", exact: true })).toBeVisible();
  const openInApp = page.getByRole("menuitem", { name: "应用中打开", exact: true });
  await expect(openInApp).toBeVisible();
  await openInApp.hover();

  const submenu = page.getByRole("menu", { name: "应用中打开", exact: true });
  await expect(submenu).toBeVisible();
  await expect(submenu.getByRole("menuitem")).toHaveCount(3);
  const fileManagerLabel = process.platform === "win32" ? "资源管理器" : process.platform === "darwin" ? "访达" : "文件管理器";
  const fileManager = submenu.getByRole("menuitem").first();
  await expect(fileManager).toHaveAccessibleName(fileManagerLabel);
  await expect(fileManager.locator('svg[data-app-icon="file-manager"]')).toBeVisible();
  for (const name of ["VS Code", "Visual Studio"]) {
    const item = submenu.getByRole("menuitem", { name, exact: true });
    await expect(item).toBeVisible();
    await expect(item.locator("[data-app-icon]")).toBeVisible();
  }
  await expect(submenu.getByRole("menuitem", { name: "VS Code", exact: true }).locator('[data-app-icon="vscode"]')).toBeVisible();
  await expect(submenu.getByRole("menuitem", { name: "Visual Studio", exact: true }).locator('[data-app-icon="visual-studio"]')).toBeVisible();

  await fileManager.click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("workspace_open_dir") ?? false)).toBe(true);
  const explorerCalls = (await probe(page)).calls.slice(callsBefore);
  expect(explorerCalls).toContain("workspace_open_dir");
  expect(explorerCalls).not.toContain("workspace_open_in_ide");
  await expect(page.locator('[role="menu"]:visible')).toHaveCount(0);

  const ideCallsBefore = (await probe(page)).calls.length;
  await workspace.getByRole("button", { name: "更多工作区操作", exact: true }).click();
  const openInAgain = page.getByRole("menuitem", { name: "应用中打开", exact: true });
  await expect(openInAgain).toBeVisible();
  await openInAgain.hover();
  const ideSubmenu = page.getByRole("menu", { name: "应用中打开", exact: true });
  await expect(ideSubmenu).toBeVisible();
  await ideSubmenu.getByRole("menuitem", { name: "Visual Studio", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedInIde ?? null))
    .toMatchObject({ ideId: "visual-studio" });
  const callsAfter = (await probe(page)).calls.slice(ideCallsBefore);
  expect(callsAfter).toContain("workspace_open_in_ide");
  expect(callsAfter).not.toContain("workspace_open_dir");
  await expect(page.locator('[role="menu"]:visible')).toHaveCount(0);
});

test("settling a long streamed code fence keeps its DOM while the next paragraph starts", async ({ page }) => {
  // 一包补完代码、闭合围栏并开始新段落，不能在最终解析回包前拆掉已显示的代码块。
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const push = (delta: string) => stream.evaluate((emit, delta) => {
    emit({ type: "textDelta", contentIndex: 0, delta });
  }, delta);
  const live = page.locator("[data-stream-answer] .prose-dsh");
  const code = live.locator(".md-code-block");
  await push("```ts\n" + "const example = 123;\n".repeat(220) + "// 末行");
  await expect(code).toContainText("末行");
  const original = await code.elementHandle();
  await push("补齐\n```\n\n下一段");
  await expect(live.locator("p")).toHaveText("下一段");
  await expect(code.locator(".shiki")).toContainText("末行补齐");
  expect(await original.evaluate((node) => node.isConnected)).toBe(true);
});

for (const [palettePreset, deviceScaleFactor] of [["aurora", 1], ["dusk", 1.25]] as const) {
  test.describe(`流式正文清晰度 ${palettePreset} ${deviceScaleFactor}x`, () => {
    test.use({ deviceScaleFactor });

    test("连续换行时逐帧对齐物理像素，停顿和恢复后都释放变换", async ({ page }) => {
      await page.addInitScript((palettePreset) => {
        localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset }));
      }, palettePreset);
      await open(page, "scenario=long&theme=dark");
      await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
      const stream = await startFastStream(page);
      const content = page.locator("[data-chat-content]");
      for (const phase of ["开始", "恢复"]) {
        const samples = await stream.evaluate(async (emit, phase) => {
          const column = document.querySelector("[data-chat-content]")!;
          const offsets: number[] = [];
          let sent = 0, next = 0;
          while (sent < 12 || performance.now() < next + 300) {
            const now = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
            const transform = getComputedStyle(column).transform;
            if (transform !== "none") offsets.push(new DOMMatrixReadOnly(transform).m42 * devicePixelRatio);
            if (sent < 12 && now >= next) {
              emit({ type: "textDelta", contentIndex: 0, delta: `${phase}输出第 ${++sent} 段，检查中文和 English。\n\n` });
              next = now + 85;
            }
          }
          return offsets;
        }, phase);
        expect(new Set(samples).size).toBeGreaterThan(3);
        // 浏览器序列化 matrix() 会对小数 CSS 像素截位。
        expect(Math.max(...samples.map((px) => Math.abs(px - Math.round(px))))).toBeLessThan(0.01);
        await expect(content).toContainText(`${phase}输出第 12 段`);
        await expect(content).toHaveCSS("transform", "none");
        await expect(content).toHaveCSS("will-change", "auto");
        await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
      }
    });
  });
}

test("成功写入触发工作区刷新，无变化写入跳过刷新", async ({ page }) => {
  await open(page, "scenario=session");
  const counts = await page.evaluate(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const original = api.agentPrompt;
    let refreshes = 0;
    const observed: number[] = [];
    api.agentPrompt = async (sessionId, _text, _images, _mode, emit) => {
      emit({ type: "runStarted", sessionId, runId: "write-receipts" });
      for (const [index, unchanged] of [true, false, true].entries()) {
        const call = { toolName: "write", toolCallId: "write-" + index };
        emit({ type: "toolExecStart", ...call });
        emit({ type: "toolExecEnd", ...call, durationMs: 1, isError: false, result: {
          content: [], details: { path: "example.txt", ...(unchanged ? { fileUnchanged: true } : {}) },
        } });
        observed.push(refreshes);
      }
      return { runId: "write-receipts", queued: false };
    };
    try {
      await useSessionStore.getState().sendPrompt("合成写入回执", [], "normal", () => { refreshes++; });
    } finally {
      api.agentPrompt = original;
    }
    return observed;
  });
  expect(counts).toEqual([0, 1, 1]);
});

test("批量编辑只计完整收到的块，执行后显示实际行数", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  const stream = await startFastStream(page);
  const call = { toolName: "edit", toolCallId: "batch-edit" };
  await stream.evaluate((emit, args) => emit({ type: "toolCallStart", contentIndex: 1, ...args }), call);
  const delta = (json: string) => stream.evaluate((emit, partialJson) =>
    emit({ type: "toolCallArgsDelta", contentIndex: 1, partialJson }), json);
  const first = { old_string: 'a}"', new_string: "b" };
  const second = { old_string: "b", new_string: "c" };
  const row = page.locator(".pragent-tool-row").filter({ hasText: "正在编辑" });
  await delta('{"edits":[' + JSON.stringify(first) + ',{"old_string":"b","new_string":"');
  await expect(row).toContainText("已收到 1 个编辑块");
  await delta('c"}],"file_path":"demo.ts"}');
  await expect(row).toContainText("已收到 2 个编辑块");
  await stream.evaluate((emit, args) => {
    emit({ type: "toolCallReady", ...args });
    emit({ type: "toolExecStart", toolName: args.toolName, toolCallId: args.toolCallId });
  }, { ...call, arguments: { file_path: "demo.ts", edits: [first, second] } });
  await expect(row).toContainText("已收到 2 个编辑块");
  await stream.evaluate((emit, args) => emit({ type: "toolExecEnd", ...args, isError: false, durationMs: 10,
    result: { content: [{ type: "text", text: "ok" }], details: { path: "demo.ts", addedLines: 1, removedLines: 1 } } }), call);
  const done = page.locator(".pragent-tool-row").filter({ hasText: "demo.ts" });
  await expect(done).toContainText("+1");
  await expect(done).toContainText(/[-−]1/);
  await expect(done).not.toContainText("编辑块");
});

for (const [toolName, label] of [["edit", "正在编辑"], ["write", "正在写入"]] as const) {
  test(`${label}时显示工作区相对路径，准备参数期间不显示文件内容`, async ({ page }) => {
    await open(page, "scenario=session&theme=dark");
    const stream = await startFastStream(page);
    const toolCallId = `live-${toolName}`;
    const path = String.raw`e:\DEMO\pragent-sample\src\lib\format.ts`;
    const relative = "src/lib/format.ts";
    const delta = (partialJson: string) => stream.evaluate((emit, partialJson) => {
      emit({ type: "toolCallArgsDelta", contentIndex: 1, partialJson });
    }, partialJson);
    await stream.evaluate((emit, call) => {
      emit({ type: "toolCallStart", contentIndex: 1, ...call });
    }, { toolCallId, toolName });
    const row = page.locator(".pragent-tool-row").filter({ hasText: label });
    const link = row.getByRole("button", { name: relative, exact: true });
    const args = toolName === "edit"
      ? { old_string: "old_body", new_string: "new_body", file_path: path }
      : { file_path: path, content: "write_body\nsecond line" };
    const json = JSON.stringify(args);
    if (toolName === "edit") {
      // partial edit arguments stream before the target path. Only canonical replacement bodies
      // affect the line counters; old text is never rendered as a file path.
      const split = json.indexOf("DEMO");
      await delta(json.slice(0, split));
      await expect(row).toContainText("+1");
      await expect(row).not.toContainText(/old_body|new_body/);
      await expect(row.locator("button")).toHaveCount(1);
      await delta(json.slice(split, -1));
    } else {
      const split = json.indexOf("second line");
      await delta(json.slice(0, split));
      await expect(link).toBeVisible();
      await expect(row).toContainText(/1\s*行/);
      await delta(json.slice(split, -1));
    }
    await expect(row).toContainText("准备参数");
    await expect(link).toBeVisible();
    await expect(row).not.toContainText(/old_body|new_body|write_body|pragent-sample/);
    await expect(page.locator(".pragent-live-status")).toContainText(`${label} ${relative}`);
    await delta("}");
    await stream.evaluate((emit, call) => {
      emit({ type: "toolCallReady", ...call });
      emit({ type: "toolExecStart", toolName: call.toolName, toolCallId: call.toolCallId });
    }, { toolCallId, toolName, arguments: args });
    await expect(row).not.toContainText("准备参数");
    if (toolName === "write") await expect(row).toContainText(/2\s*行/);
    await expect(link).toBeVisible();
    await expect(page.locator(".pragent-live-status")).toContainText(`${label} ${relative}`);
    await link.click();
    await expect(page.getByTestId("files-preview-pane")).toContainText("formatDuration");
  });
}
