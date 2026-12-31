import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE_PNG } from "../../src/mocks/fixtures";

function holdReply(page: Page) {
  return page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    window.__PRAGENT_MOCK__!.beforeReply = gate.promise;
    return gate.resolve;
  });
}

test("插队跳过的工具不计失败，旧版结果也显示跳过原因", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  const release = await holdReply(page);
  await composer.fill("插队工具状态回归");
  await composer.press("Enter");
  await page.waitForFunction(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current, runStates } = useSessionStore.getState();
    return window.__PRAGENT_MOCK__?.activeRuns === 1 && runStates[current.sessionId]?.live.getState().streaming?.entryId;
  });
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current, runStates } = useSessionStore.getState();
    const id = current.sessionId;
    const entryId = runStates[id].live.getState().streaming.entryId;
    const emit = window.__PRAGENT_MOCK__!.emitAgentEvent!;
    const calls = Array.from({ length: 7 }, (_, i) => ({ toolCallId: `skip-${i}`, toolName: i ? "read" : "grep" }));
    calls.forEach((call, contentIndex) => {
      emit(id, { type: "toolCallStart", contentIndex, ...call });
      emit(id, { type: "toolCallReady", ...call, arguments: { file_path: `file-${contentIndex}.ts` } });
    });
    emit(id, { type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: "mock", modelId: "mock" });
    emit(id, { type: "toolExecStart", ...calls[0] });
    calls.forEach((call, i) => emit(id, {
      type: "toolExecEnd", ...call, isError: i !== 0, durationMs: i ? 0 : 3,
      result: {
        content: [{ type: "text", text: i ? "Skipped due to queued user message." : "found" }],
        details: i > 1 ? { status: "skipped", skipReason: "queuedUserMessage" } : undefined,
      },
    }));
    emit(id, { type: "messageStart", entryId: "after-skips", role: "assistant" });
    emit(id, { type: "textDelta", contentIndex: 0, delta: "收到新指令。" });
  });
  const turn = page.locator("[data-turn-id]").filter({ hasText: "插队工具状态回归" });
  const task = turn.locator(".pragent-task-toggle");
  if (await task.isVisible() && await task.getAttribute("aria-expanded") === "false") await task.click();
  const group = turn.getByRole("button").filter({ hasText: "1 完成 · 6 跳过" });
  await expect(group).toBeVisible();
  await expect(group).not.toContainText(/失败|已读取/);
  if (await group.getAttribute("aria-expanded") !== "true") await group.click();
  const rows = turn.locator(".pragent-tool-row").filter({ hasText: "已跳过" });
  await expect(rows.locator('[data-process-icon="skipped"]')).toHaveCount(6);
  await expect(turn.locator('[data-tone="error"]')).toHaveCount(0);
  await rows.first().locator("button[aria-expanded]").first().click();
  await expect(turn).toContainText("已收到新的用户指令，本次调用已跳过。");
  await release.evaluate((resolve) => resolve());
});

test("saved queue stays in its session and sends only the selected item", async ({ page }) => {
  await page.goto("/?scenario=session&queue=sample");
  const queue = page.getByRole("region", { name: "未发送的消息" });
  const original = page.locator("aside").first().getByRole("button", { name: /修复 formatDuration/ });
  const other = page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ });
  await expect(queue.getByText("之前保存的插队消息", { exact: true })).toBeVisible();
  await other.click();
  await expect(queue).toHaveCount(0);
  await original.click();
  await expect(queue.getByText("之前保存的追问", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_prompt");

  const composer = page.locator("[data-composer-input]");
  await composer.fill("/tree");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const tree = page.getByRole("dialog", { name: /会话分支树/ });
  await expect(tree.getByText(/处理未发送的消息，再切换分支/)).toBeVisible();
  await expect(tree.getByRole("button", { name: "跳转到此节点" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(tree).toHaveCount(0);

  await queue.getByRole("button", { name: "编辑排队消息" }).first().click();
  await queue.getByRole("textbox", { name: "编辑排队消息" }).fill("审阅后手动发送");
  await queue.getByRole("button", { name: "保存修改" }).click();
  await expect(queue.getByText("审阅后手动发送", { exact: true })).toBeVisible();
  await queue.getByRole("button", { name: "发送此消息" }).first().click();
  await expect(queue.getByText("审阅后手动发送", { exact: true })).toHaveCount(0);
  await expect(page.getByText("审阅后手动发送", { exact: true })).toBeVisible();
  await expect(queue.getByText("之前保存的追问", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  // Closing an unsent message retracts it into the composer instead of discarding it.
  await queue.getByRole("button", { name: "取消并恢复到输入框" }).click();
  await expect(queue).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toHaveText("之前保存的追问");
  await other.click();
  await original.click();
  await expect(queue).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "agent_send_recovered").length)).toBe(1);
});

test("browses queued messages in the composer without reordering them or delaying steering", async ({ page }) => {
  await page.goto("/?scenario=session&goal=stalled");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  const release = await holdReply(page);
  await composer.fill("先处理当前任务");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);

  const dock = page.locator(".pragent-composer-shell").getByTestId("queue-dock");
  const count = dock.locator(".queue-dock-count");
  const current = dock.locator(".queue-page:not([aria-hidden])");
  const bubbles = page.locator("[data-user-bubble]").filter({ hasText: /插话优先|第.条排队/ });
  for (const [index, text] of ["第一条排队", "第二条排队", "第三条排队"].entries()) {
    await composer.fill(text);
    await composer.press("Alt+Enter");
    await expect(current).toHaveText("第一条排队");
    if (!index) await expect(count).toHaveCount(0);
    else await expect(count).toHaveText(`1 / ${index + 1}`);
  }
  await expect(bubbles).toHaveCount(0);
  await composer.fill("插话优先");
  await composer.press("Enter");
  await expect(bubbles).toHaveText(["插话优先"]);
  await expect(dock).not.toContainText("插话优先");
  await expect(count).toHaveText("1 / 3");
  await expect(dock.locator(".queue-item")).toHaveCount(1);
  const geometry = await dock.evaluate((row) => {
    const shell = row.closest(".pragent-composer-shell")!;
    const goal = shell.querySelector("[data-goal-bar]")!.getBoundingClientRect();
    const input = shell.querySelector("[data-composer-box]")!.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    return [Math.abs(rect.width - goal.width), Math.abs(rect.top - goal.bottom), Math.abs(input.top - rect.bottom)];
  });
  expect(Math.max(...geometry)).toBeLessThanOrEqual(1);

  await current.hover();
  const scrollTop = () => page.locator(".pragent-chat-scroll").evaluate((el) => el.scrollTop);
  const before = await scrollTop();
  const flips = await dock.evaluateHandle((row) => {
    const seen: string[] = [];
    row.addEventListener("animationstart", (event) => {
      if ((event as AnimationEvent).animationName === "queue-page-in") {
        seen.push(row.querySelector("[data-flip]")!.getAttribute("data-flip")!);
      }
    });
    return seen;
  });
  await page.mouse.wheel(0, 100);
  await expect(current).toHaveText("第二条排队");
  await expect(dock.locator(".queue-leaving")).toHaveCount(0);
  await page.mouse.wheel(0, -100);
  await expect(current).toHaveText("第一条排队");
  await expect(dock.locator(".queue-leaving")).toHaveCount(0);
  expect(await flips.jsonValue()).toEqual(["next", "previous"]);
  expect(await scrollTop()).toBe(before);

  // 快速反向时两个页面都从上一帧继续，翻到边界仍可用方向键返回。
  const next = dock.getByRole("button", { name: "下一条排队消息" });
  await next.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(current).toHaveText("第三条排队");
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(current).toHaveText("第一条排队");
  await dock.getByRole("button", { name: "下一条排队消息" }).click();
  await expect(current).toHaveText("第二条排队");
  await dock.getByRole("button", { name: "编辑排队消息" }).press("ArrowDown");
  await expect(count).toHaveText("3 / 3");
  await expect(current).toHaveText("第三条排队");
  await expect(dock.getByRole("button", { name: "下一条排队消息" })).toBeDisabled();
  await release.evaluate((resolve) => resolve());
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(dock).toHaveCount(0);
  await expect(bubbles).toHaveText(["插话优先", "第一条排队", "第二条排队", "第三条排队"]);
  await expect(page.locator("[data-turn-id]").filter({ hasText: "插话优先" })).toContainText("已收到「插话优先」");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.calls)).not.toContain("agent_abort");
});

test("a consumed queue edit can be appended to the current draft without resending", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  const release = await holdReply(page);
  await composer.fill("处理当前任务");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(1);
  await composer.fill("原排队内容");
  await composer.press("Alt+Enter");
  const dock = page.getByTestId("queue-dock");
  await expect(dock).toContainText("原排队内容");
  await composer.fill("先前的草稿");
  await dock.getByRole("button", { name: "编辑排队消息" }).click();
  await dock.getByRole("textbox").fill("还没保存的改动");
  await release.evaluate((resolve) => resolve());
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(0);
  await expect(dock.getByRole("alert")).toContainText("已离开队列");
  const restore = dock.getByRole("button", { name: "将修改追加到草稿" });
  await expect(restore).toBeVisible();
  await restore.click();
  await expect(dock).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect.poll(() => composer.innerText()).toBe("先前的草稿\n\n还没保存的改动");
  await expect(page.locator("[data-user-bubble]").filter({ hasText: "原排队内容" })).toHaveCount(1);
  await expect(page.locator("[data-user-bubble]").filter({ hasText: "还没保存的改动" })).toHaveCount(0);
});

test("retracting a pending steer restores its text and image without stopping the reply", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  const release = await holdReply(page);
  await composer.fill("等待插话");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(1);
  await page.evaluate(async (data) => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    useSessionStore.getState().setComposerImages([{ data, mimeType: "image/png", name: "note.png" }]);
  }, LANDSCAPE_PNG);
  const preview = page.locator(".pragent-attachment-preview img");
  await expect(preview).toBeVisible();
  await composer.fill("附图插话");
  await composer.press("Enter");
  const turn = page.locator("[data-turn-id]").filter({ hasText: "附图插话" });
  await expect(preview).toHaveCount(0);
  await composer.fill("现有草稿");
  await turn.getByRole("button", { name: "取消并恢复到输入框" }).click();
  await expect(turn).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect.poll(() => composer.innerText()).toBe("现有草稿\n附图插话");
  await expect(preview).toHaveAttribute("src", `data:image/png;base64,${LANDSCAPE_PNG}`);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(1);
  await release.evaluate((resolve) => resolve());
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(0);
  await expect(turn).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.calls)).not.toContain("agent_abort");
});

test("a question closing keeps edits to a queued follow-up recoverable", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试问答 多选");
  await composer.press("Enter");
  const question = page.getByRole("form", { name: /Agent 提问/ });
  await question.getByRole("checkbox", { name: /保持兼容/ }).check();
  await composer.fill("待回答后再做");
  await composer.press("Alt+Enter");
  const dock = page.getByTestId("queue-dock");
  await dock.getByRole("button", { name: "编辑排队消息" }).click();
  await dock.getByRole("textbox").fill("提问期间的修改");
  await question.getByRole("button", { name: "提交回答" }).click();
  await expect(question).toHaveCount(0);
  await expect(dock.getByRole("button", { name: "将修改追加到草稿" })).toBeVisible();
  await dock.getByRole("button", { name: "将修改追加到草稿" }).click();
  await expect(composer).toHaveText("提问期间的修改");
});

test("returning from a question keeps the queued reply visible without opening the model menu", async ({ page }) => {
  // 提问卡收起后，底栏移到静止的鼠标下方时不应自动展开模型菜单。
  await page.setViewportSize({ width: 1347, height: 932 });
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试问答 多选");
  await composer.press("Enter");
  const question = page.getByRole("form", { name: /Agent 提问/ });
  await question.getByRole("checkbox", { name: /保持兼容/ }).check();
  await composer.fill("待回答后接着做");
  await composer.press("Alt+Enter");
  await expect(page.getByTestId("queue-dock")).toContainText("待回答后接着做");
  await question.getByRole("button", { name: "提交回答" }).click();
  await expect(question).toHaveCount(0);
  const reply = page.locator("[data-turn-id]").filter({ hasText: "待回答后接着做" });
  await expect(reply).toContainText("已收到「待回答后接着做」");
  await expect(page.getByTestId("queue-dock")).toHaveCount(0);
  await expect(page.locator(".pragent-model-trigger")).toHaveAttribute("aria-expanded", "false");
});

test("interrupts the current run and immediately sends only the selected queued message", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  const question = page.getByRole("form", { name: /Agent 提问/ });
  const dock = page.getByTestId("queue-dock");
  const unsent = page.getByRole("region", { name: "未发送的消息" });
  const first = "保留第一条排队消息";
  const selected = "立即发送第二条排队消息";

  await composer.fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(question).toBeVisible();
  await composer.fill(first);
  await composer.press("Alt+Enter");
  await expect(dock.getByText(first, { exact: true })).toBeVisible();
  await composer.fill(selected);
  await composer.press("Alt+Enter");
  await dock.getByRole("button", { name: "下一条排队消息" }).click();
  await composer.fill("独立草稿");

  const row = dock.locator(".queue-item").filter({ hasText: selected });
  await row.getByRole("button", { name: "中断并立即发送" }).click();
  await expect(question).toHaveCount(0);
  await expect(unsent.getByText(first, { exact: true })).toBeVisible();
  await expect(dock.getByText(selected, { exact: true })).toHaveCount(0);
  await expect(page.getByText(selected, { exact: true })).toHaveCount(1);
  await expect(page.getByText(first, { exact: true })).toHaveCount(1);
  await expect(composer).toHaveText("独立草稿");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) =>
    cmd === "agent_abort" || cmd === "agent_send_recovered"
  ))).toEqual(["agent_abort", "agent_send_recovered"]);
});

test("插队气泡的闪电按钮打断旧任务，只启动选中的插话并保留附件、草稿和其余队列", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  const question = page.getByRole("form", { name: /Agent 提问/ });
  const interrupt = page.getByRole("button", { name: "立即打断并开始" });
  const unsent = page.getByRole("region", { name: "未发送的消息" });
  await composer.fill("测试问答");
  await composer.press("Enter");
  await expect(question).toBeVisible();
  await expect(interrupt).toHaveCount(0);

  await composer.fill("稍后处理的插话");
  await composer.press("Enter");
  await composer.fill("稍后处理的追问");
  await composer.press("Alt+Enter");
  await page.evaluate(async (data) => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    useSessionStore.getState().setComposerImages([{ data, mimeType: "image/png", name: "note.png" }]);
  }, LANDSCAPE_PNG);
  await composer.fill("测试命令标题");
  await composer.press("Enter");
  await expect(interrupt).toHaveCount(2);
  const turn = page.locator("[data-turn-id]").filter({ hasText: "测试命令标题" });
  const selected = turn.getByRole("button", { name: "立即打断并开始" });
  await expect(selected).toBeEnabled();
  const id = await turn.getAttribute("data-turn-id");
  await composer.fill("独立草稿");
  await expect(question).toBeVisible();
  await selected.click();

  await expect(question).toHaveCount(0);
  await expect(turn).toContainText("已找到代理相关定义。");
  await expect(turn).toHaveAttribute("data-turn-id", id!);
  await expect(turn.locator("[data-user-bubble]")).toHaveCount(1);
  await expect(turn.locator("[data-user-image-gallery] img")).toHaveAttribute("src", `data:image/png;base64,${LANDSCAPE_PNG}`);
  await expect(interrupt).toHaveCount(0);
  await expect(unsent.getByText("稍后处理的插话", { exact: true })).toBeVisible();
  await expect(unsent.getByText("稍后处理的追问", { exact: true })).toBeVisible();
  await expect(unsent).not.toContainText("测试命令标题");
  await expect(composer).toHaveText("独立草稿");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.calls.filter((cmd) =>
    cmd === "agent_abort" || cmd === "agent_send_recovered"
  ))).toEqual(["agent_abort", "agent_send_recovered"]);
});

test("steering input does not finish or collapse the current process until the run naturally ends", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试插队保持过程展开");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await expect(page.locator(".dsh-thinking-scroll")).toBeVisible();

  await composer.fill("插队消息内容");
  await composer.press("Enter");
  const insertedMessage = page.locator("[data-user-bubble]").filter({ hasText: "插队消息内容" });
  await expect(insertedMessage).toBeVisible();
  await expect(page.getByTestId("queue-dock")).toHaveCount(0);
  const bubble = await insertedMessage.elementHandle();

  const originalTurn = page.locator("[data-turn-id]").filter({ hasText: "测试插队保持过程展开" });
  const process = originalTurn.locator(".pragent-task-toggle");
  await expect(process).toHaveAttribute("aria-expanded", "true");
  expect(await bubble.evaluate((node) => node.isConnected)).toBe(true);
  await expect(insertedMessage).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(process).toHaveAttribute("aria-expanded", "false");
});

test("next-input collapses an expanded finished process when the next turn is sent", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "pragent-experience-prefs-v1",
      JSON.stringify({ collapseTiming: "next-input" })
    );
  });
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试命令标题");
  await composer.press("Enter");
  // 短任务可能在首次轮询前完成，等首轮的最终回复和过程都已挂载。
  const firstTurn = page.locator("[data-turn-id]").filter({ hasText: "测试命令标题" });
  await expect(firstTurn).toContainText("已找到代理相关定义。");
  const process = firstTurn.locator(".pragent-task-toggle");
  await expect(process).toBeVisible();
  if ((await process.getAttribute("aria-expanded")) !== "true") await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");

  await composer.fill("长思考第二轮验证");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await expect(process).toHaveAttribute("aria-expanded", "false", { timeout: 1_000 });
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
});

test("切回流式思考时首帧恢复已有内容，后续增量继续平滑显示", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  const release = await holdReply(page);
  await composer.fill("恢复思考输出");
  await composer.press("Enter");
  const selector = '.dsh-thinking-scroll[data-thinking-streaming="true"]';
  const live = page.locator(selector);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  const sendDelta = (text: string) => page.evaluate(delta =>
    window.__PRAGENT_MOCK__!.emitAgentEvent!("mock-session", { type: "thinkingDelta", contentIndex: 0, delta }), text);
  await page.evaluate(() => window.__PRAGENT_MOCK__!.emitAgentEvent!("mock-session", { type: "thinkingStart", contentIndex: 0 }));
  await sendDelta("甲".repeat(600));
  await expect(live).toHaveText("甲".repeat(600));
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(live).toHaveCount(0);
  const sample = await page.evaluateHandle(async (selector) => {
    const path = "/src/stores/useSessionStore.ts";
    const url = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === path)?.name ?? path;
    const { useSessionStore } = await import(url);
    const received = () => {
      const run = useSessionStore.getState().runStates["mock-session"];
      const parts = run?.live.getState().streaming?.parts;
      return parts?.find((p: { type: string }) => p?.type === "thinking")?.thinking.length ?? 0;
    };
    let first: number | undefined;
    let sawPartialDelta = false;
    const observer = new MutationObserver(() => {
      const element = document.querySelector(selector);
      if (!element) return;
      const count = element.textContent!.length;
      first ??= count;
      if (count > first && count < received()) {
        sawPartialDelta = true;
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return { received, first: () => first ?? 0, partial: () => sawPartialDelta };
  }, selector);
  await sendDelta("乙".repeat(240));
  await expect.poll(() => sample.evaluate(s => s.received())).toBe(840);
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).first().click();
  await expect.poll(() => sample.evaluate(s => s.first())).toBe(840);
  await sendDelta("丙".repeat(180));
  await expect.poll(() => sample.evaluate(s => s.partial())).toBe(true);
  await expect(live).toHaveText("甲".repeat(600) + "乙".repeat(240) + "丙".repeat(180));
  await release.evaluate(resume => resume());
});

test("finishing a run keeps a manually expanded older turn open", async ({ page }) => {
  await page.goto("/?scenario=session");
  const olderTurn = page.locator('[data-turn-id="u1"]');
  const process = olderTurn.locator(".pragent-task-toggle");
  await expect(process).toHaveAttribute("aria-expanded", "false");

  const composer = page.locator("[data-composer-input]");
  await composer.fill("长思考验证手动展开");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(process).toHaveAttribute("aria-expanded", "true");
});

test("stopping an active run keeps both queue modes without adding conversation messages", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();
  await composer.fill("中断前插队");
  await composer.press("Enter");
  await expect(page.getByText("中断前插队", { exact: true })).toBeVisible();
  await composer.fill("中断前追问");
  await composer.press("Alt+Enter");
  const dock = page.getByTestId("queue-dock");
  await expect(dock.getByText("中断前追问", { exact: true })).toBeVisible();
  await expect(dock).not.toContainText("中断前插队");
  const steering = page.locator("[data-user-bubble]").filter({ hasText: "中断前插队" });
  await expect(steering).toBeVisible();
  // Both the pending question card and the composer expose a stop control now.
  await page
    .getByRole("form", { name: /Agent 提问/ })
    .getByRole("button", { name: "停止生成", exact: true })
    .click();
  const queue = page.getByRole("region", { name: "未发送的消息" });
  await expect(queue.getByText("中断前插队", { exact: true })).toBeVisible();
  await expect(steering).toHaveCount(0);
  await expect(queue.getByText("中断前追问", { exact: true })).toBeVisible();
  await expect(page.getByText("中断前追问", { exact: true })).toHaveCount(1);
});

test("报错卡片可在工具完成后原地重试 HTTP 402，保留原消息和草稿", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("保留这条草稿");
  const release = await holdReply(page);
  // 模拟示例会话完成读文件、编辑和测试后，在请求最终回答时遇到 402。
  await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const { current } = useSessionStore.getState();
    useSessionStore.setState({
      current: { ...current, linearEntries: current.linearEntries.slice(0, -1) },
      lastRunStatus: "error",
      lastError: 'LLM provider error: OpenAI Responses HTTP 402: {"error":{"code":"insufficient_quota","message":"insufficient balance","request_id":"mock-request-id","type":"insufficient_quota"}}',
    });
  });
  const card = page.locator('.pragent-run-notice[data-tone="error"]');
  await expect(card.getByRole("alert")).toContainText("HTTP 402");
  await expect(card.getByRole("button", { name: "关闭" })).toBeVisible();
  await card.getByRole("button", { name: "重试", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.waitForFunction(() => window.__PRAGENT_MOCK__?.activeRuns === 1);
  await expect(composer).toHaveText("保留这条草稿");
  await release.evaluate((resolve) => resolve());
  await page.waitForFunction(() => window.__PRAGENT_MOCK__?.activeRuns === 0);
  await expect(card).toHaveCount(0);
  await expect(page.locator("[data-user-bubble]")).toHaveCount(1);
  await expect(composer).toHaveText("保留这条草稿");
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls);
  expect(calls.filter((cmd) => cmd === "agent_retry" || cmd === "agent_prompt")).toEqual(["agent_retry"]);
});

test("报错卡片重试失败后仍可重试或关闭，不重复发送用户消息", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试运行失败");
  await composer.press("Enter");
  const card = page.locator('.pragent-run-notice[data-tone="error"]');
  const retry = card.getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeVisible();
  await retry.press("Enter");
  await page.waitForFunction(() => window.__PRAGENT_MOCK__?.calls.includes("agent_retry"));
  await expect(card.getByRole("alert")).toContainText("模型服务返回错误");
  await expect(card.getByRole("alert")).toContainText("测试运行失败详情");
  await expect(retry).toBeEnabled();
  await card.getByRole("button", { name: "关闭" }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator("[data-user-bubble]").filter({ hasText: "测试运行失败" })).toHaveCount(1);
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls);
  expect(calls.filter((cmd) => cmd === "agent_retry" || cmd === "agent_prompt")).toEqual(["agent_prompt", "agent_retry"]);
});
