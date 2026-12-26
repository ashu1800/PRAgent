import { expect, test, type Page } from "@playwright/test";

// 用真实会话的消息结构构造历史，排除加载网络、构造样本和应用首次启动的耗时。
async function exercise(page: Page, singleTurn: boolean, steps = 3200) {
  await page.goto("/?scenario=long&theme=dark");
  await expect(page.locator('[data-turn-id="lu159"]')).toBeAttached();
  const metrics = await page.evaluate(async ({ single, steps }) => {
    const url = performance.getEntriesByType("resource").find((r) => new URL(r.name).pathname === "/src/stores/useSessionStore.ts")!.name;
    const { useSessionStore: store } = await import(url) as typeof import("../../src/stores/useSessionStore");
    const current = store.getState().current!;
    const [user, assistant, result, final] = current.linearEntries;
    if (user.kind !== "message" || user.message.role !== "user" || assistant.kind !== "message" || assistant.message.role !== "assistant" || result.kind !== "message" || result.message.role !== "toolResult") throw new Error("样本结构不符");
    const userMessage = user.message;
    const assistantMessage = assistant.message;
    const resultMessage = result.message;
    let linearEntries: typeof current.linearEntries = [];
    const step = (i: number) => {
      if (!single || i === 0) linearEntries.push({ ...user, id: `u-${i}`, message: { ...userMessage, content: [{ type: "text", text: `检查模块 ${i}` }] } });
      const path = `src/module-${i}.ts`;
      linearEntries.push({ ...assistant, id: `a-${i}`, message: { ...assistantMessage, content: [
        ...(single && i % 20 === 0 ? [{ type: "text" as const, text: `进度 ${i}` }] : []),
        { type: "toolCall", id: `c-${i}`, name: "read", arguments: { path } },
      ] } }, { ...result, id: `r-${i}`, message: { ...resultMessage, toolCallId: `c-${i}`, details: { path } } });
      if (!single) linearEntries.push({ ...final, id: `f-${i}` });
    };
    for (let i = 0; i < steps; i++) step(i);
    const update = async () => {
      const start = performance.now();
      store.setState({ current: { ...current, linearEntries }, isRunning: true, runningSessionId: current.sessionId });
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return Math.round(performance.now() - start);
    };
    const mount = await update();
    const append = [];
    for (let i = steps; i < steps + 3; i++) {
      linearEntries = linearEntries.slice();
      step(i);
      append.push(await update());
    }
    return { mount, append, nodes: document.querySelectorAll('[data-turn-id] *').length, marks: document.querySelectorAll('[data-turn-nav-mark]').length };
  }, { single: singleTurn, steps });
  const sample = `${singleTurn ? "单轮" : "多轮"} ${steps} 步`;
  console.log(`${sample}，更新至第二帧（毫秒）及节点数`, metrics);
  expect(metrics.mount, `${sample} 首次更新`).toBeLessThan(2500);
  expect(Math.max(...metrics.append), `${sample} 最慢一次增量更新`).toBeLessThan(1000);
  return metrics;
}

test("单轮 10000 步追加后仍只挂载末页", async ({ page }) => {
  const { nodes } = await exercise(page, true, 10000);
  await expect(page.locator('[data-turn-id="u-0"]')).toContainText("进度 9980");
  expect(nodes).toBeLessThan(1500);
});

test("正文密集的 1462 次调用只挂载小页，跨轮追加不重绘历史且迟到结果可见", async ({ page }) => {
  await page.goto("/?scenario=long&theme=dark");
  await expect(page.locator('[data-turn-id="lu159"]')).toBeAttached();
  const probe = await page.evaluateHandle(async () => {
    const url = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === "/src/stores/useSessionStore.ts")!.name;
    const { useSessionStore: store } = await import(url) as typeof import("../../src/stores/useSessionStore");
    const current = store.getState().current!;
    const [user, assistant, result, final] = current.linearEntries;
    if (assistant.kind !== "message" || assistant.message.role !== "assistant" || result.kind !== "message" || result.message.role !== "toolResult") throw new Error("样本结构不符");
    const reply = result.message;
    const entries: typeof current.linearEntries = [{ ...user, id: "dense" }];
    for (let i = 0; i < 473; i++) {
      const calls = Array.from({ length: i === 472 ? 1 : i < 45 ? 4 : 3 }, (_, j) => ({
        type: "toolCall" as const, id: `c${i}-${j}`, name: "read", arguments: { path: `m${i}-${j}.ts` },
      }));
      entries.push({ ...assistant, id: `a${i}`, message: { ...assistant.message, content: [
        { type: "thinking", thinking: "检查模块" }, { type: "text", text: `进度 ${i}` }, ...calls,
      ] } });
      if (i === 472) continue; // 最后一次调用跨轮返回。
      for (const call of calls) entries.push({ ...result, id: `r${call.id}`, message: { ...reply, toolCallId: call.id } });
    }
    const update = async (linearEntries: typeof entries) => {
      store.setState({ current: { ...current, linearEntries }, isRunning: true, runningSessionId: current.sessionId });
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    };
    await update(entries);
    const renders = () => (window as Window & { __PRAGENT_MOCK__?: { turnRenders?: Record<string, number> } }).__PRAGENT_MOCK__?.turnRenders?.dense ?? 0;
    const next = [...entries, final, user, assistant];
    return { advance: () => update(next), append: async () => {
      const before = renders();
      await update([...next, result]);
      const after = renders();
      await update([...next, result, { ...result, id: "late", message: { ...reply, toolCallId: "c472-0" } }]);
      return { before, after, refreshed: renders() };
    } };
  });
  const turn = page.locator('[data-turn-id="dense"]');
  await expect(turn).toContainText("进度 472");
  expect(await turn.locator("[data-message-id]").count()).toBeLessThanOrEqual(24);
  await turn.getByRole("button", { name: "显示更早的 12 条消息" }).click();
  await expect(turn).toContainText("进度 450");
  await probe.evaluate(p => p.advance());
  await expect(turn.locator('[data-message-id="a472"]')).toHaveCount(0);
  const { before, after, refreshed } = await probe.evaluate(p => p.append());
  expect(before).toBeGreaterThan(0);
  expect(after).toBe(before);
  expect(refreshed).toBeGreaterThan(after);
  const toggle = turn.locator(".pragent-task-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(turn.locator('[data-result-id="late"]')).toBeVisible();
});

test("5000 轮查找快速替换关键词后只定位最终命中", async ({ page }) => {
  const { marks } = await exercise(page, false, 5000);
  expect(marks).toBeLessThan(100);
  await page.locator("[data-composer-input]").press("Control+f");
  const input = page.getByRole("search", { name: "查找当前对话..." }).getByRole("textbox");
  await input.fill("module-4990.ts");
  await input.fill("module-101.ts");
  await expect(page.locator('[data-turn-landing="find"]')).toHaveAttribute("data-turn-id", "u-101");
  expect(await page.locator("[data-turn-id]").count()).toBeLessThanOrEqual(24);
});

test("长会话切换后恢复用户阅读位置，回底后不再恢复旧锚点", async ({ page }) => {
  await page.goto("/?scenario=long&theme=dark");
  const sidebar = page.locator("aside").first();
  const switchBack = async () => {
    await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
    await expect(page.locator("[data-turn-id]")).toHaveCount(1);
    await sidebar.getByRole("button", { name: /长会话压力测试/ }).first().click();
  };
  const turn = page.locator('[data-turn-id="lu7"]');
  await page.locator('[data-turn-nav-mark="7"]').click();
  await expect(turn).toBeInViewport();
  const top = await turn.evaluate(node => node.getBoundingClientRect().top);
  await switchBack();
  await expect(turn).toBeInViewport();
  await expect.poll(() => turn.evaluate((node, previous) => Math.abs(previous - node.getBoundingClientRect().top), top)).toBeLessThan(5);
  await page.getByRole("button", { name: "回到底部", exact: true }).click();
  await expect(page.locator('[data-turn-id="lu159"]')).toBeInViewport();
  await switchBack();
  await expect(page.locator('[data-turn-id="lu159"]')).toBeInViewport();
  await expect(turn).toHaveCount(0);
});

test("单轮 3200 步仍可继续追加并查看早期过程", async ({ page }) => {
  const { nodes } = await exercise(page, true);
  const turn = page.locator('[data-turn-id="u-0"]');
  await expect(turn).toContainText("进度 3200");
  expect(nodes).toBeLessThan(1500);
  await expect(turn).not.toContainText("进度 3100");
  await turn.getByRole("button", { name: "显示更早的 48 条消息" }).click();
  await expect(turn).toContainText("进度 3100");
  await expect(turn).toContainText("检查模块 0");
  await turn.getByRole("button", { name: "显示更早的 48 条消息" }).click();
  await expect(turn).toContainText("进度 3040");
  await expect(turn).not.toContainText("进度 3100");
  await turn.getByRole("button", { name: "查看后续步骤" }).click();
  await expect(turn).toContainText("进度 3100");
  await expect(turn).toContainText("进度 3200");
});

test("多轮 3200 步的导航和历史跳转保持有限挂载", async ({ page }) => {
  const { marks } = await exercise(page, false);
  await expect(page.locator('[data-turn-id="u-3202"]')).toBeAttached();
  expect(marks).toBeGreaterThan(0);
  expect(marks).toBeLessThan(100);
  const rail = page.locator("[data-turn-nav-rail]");
  await rail.locator('[data-turn-nav-mark="3202"]').press("Home");
  await expect(rail.locator('[data-turn-nav-mark="0"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-turn-id="u-0"]')).toBeInViewport();
  expect(await page.locator("[data-turn-id]").count()).toBeLessThanOrEqual(24);
  await page.keyboard.press("End");
  await expect(rail.locator('[data-turn-nav-mark="3202"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-turn-id="u-3202"]')).toBeInViewport();
  await page.getByRole("button", { name: "查看后续对话" }).click();
  await expect(page.locator('[data-turn-id="u-12"]')).toBeInViewport();
  await page.getByRole("button", { name: "查看更早的对话" }).click();
  await expect(page.locator('[data-turn-id="u-0"]')).toBeInViewport();
});
