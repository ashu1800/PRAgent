import { expect, test, type Page } from "@playwright/test";

async function startReview(page: Page) {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.beforeReply = new Promise<void>(() => {}); });
  await page.locator("[data-composer-input]").fill("合成审批卡");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  return page.evaluateHandle(async () => {
    const load = (path: string) => import(performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === path)?.name ?? path);
    const { useSessionStore } = await load("/src/stores/useSessionStore.ts");
    const { api } = await load("/src/lib/tauri.ts");
    const { useAppStore } = await load("/src/stores/useAppStore.ts");
    const { sessionId } = useSessionStore.getState().current;
    const receipt = Promise.withResolvers<void>();
    const clipboard = Promise.withResolvers<void>();
    const decisions: unknown[][] = [];
    const copies: string[] = [];
    api.agentResolvePlanReview = (...args: unknown[]) => { decisions.push(args); return receipt.promise; };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => {
        copies.push(value);
        if (value === "A") await clipboard.promise;
      },
    } });
    return {
      plan(reviewId: string) {
        window.__PRAGENT_MOCK__!.emitAgentEvent!(sessionId, { type: "planReviewRequested", reviewId, plan: reviewId, title: reviewId });
      },
      batch() {
        window.__PRAGENT_MOCK__!.emitAgentEvent!(sessionId, { type: "toolApprovalRequested",
          approvalId: "review-batch", toolCallId: "edit", toolName: "edit",
          arguments: { file_path: "sample.txt", edits: [
            { old_string: "first-before", new_string: "first-after" },
            { old_string: "second-before", new_string: "", replace_all: true },
            { old_string: "third-before", new_string: "x".repeat(8500) + "end-of-edit" },
          ] },
        });
      },
      english: () => useAppStore.getState().setLocale("en"),
      finish: () => receipt.resolve(),
      async finishPreviousCopy() {
        const schedule = window.setTimeout.bind(window);
        let feedbackTimers = 0;
        window.setTimeout = (handler, delay, ...args) => {
          if (delay === 1500) feedbackTimers++;
          return schedule(handler, delay, ...args);
        };
        try {
          clipboard.resolve();
          await new Promise(resolve => schedule(resolve, 0));
          return feedbackTimers;
        } finally {
          window.setTimeout = schedule;
        }
      },
      decisions: () => decisions,
      copies: () => copies,
    };
  });
}

async function openPlanPage(page: Page) {
  await page.getByRole("button", { name: "添加标签" }).click();
  await page.getByRole("option", { name: "计划", exact: true }).click();
  return page.locator("#main-view-plan");
}

test("批量编辑审批可逐块核对删除、全部替换和长文本", async ({ page }) => {
  const fixture = await startReview(page);
  await fixture.evaluate(f => f.batch());
  const approval = page.locator('[data-task-reminder]').filter({ hasText: "sample.txt" }).last();
  for (const text of ["first-before", "first-after", "second-before", "third-before", "全部替换", "删除匹配文本"]) {
    await expect(approval.getByText(text, { exact: true })).toBeVisible();
  }
  const more = approval.getByText("展开剩余内容", { exact: true });
  await more.click();
  await expect(approval.getByText(/end-of-edit/)).toBeVisible();
  await fixture.evaluate(f => f.english());
  await expect(approval.getByText("Replace all", { exact: true })).toBeVisible();
  await expect(approval.getByText("Delete matched text", { exact: true })).toBeVisible();
});

test("计划页和对话共享意见与提交状态，旧回执保留新审核", async ({ page }) => {
  const fixture = await startReview(page);
  await fixture.evaluate(f => f.plan("A"));
  const pane = await openPlanPage(page);
  await pane.locator(".pragent-card-input").fill("拆开第二步");
  await page.locator("#main-tab-chat").click();
  const chat = page.locator(".pragent-plan-card");
  await expect(chat.getByRole("textbox")).toHaveValue("拆开第二步");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(chat).toHaveCount(0);
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).first().click();
  await expect(chat.getByRole("textbox")).toHaveValue("拆开第二步");
  await chat.locator(".pragent-card-btn-secondary").click();
  await page.locator("#main-tab-plan").click();
  await expect(pane.locator(".pragent-card-btn-primary")).toBeDisabled();
  expect(await fixture.evaluate(f => f.decisions())).toEqual([["mock-session", "A", false, "拆开第二步"]]);
  await fixture.evaluate(f => f.plan("B"));
  await expect(pane.locator("h1")).toHaveText("B");
  await fixture.evaluate(async f => { f.finish(); await new Promise(requestAnimationFrame); });
  await expect(pane.locator("h1")).toHaveText("B");
  await expect(pane.locator(".pragent-card-input")).toBeEnabled();
  await expect(pane.locator(".pragent-card-input")).toHaveValue("");
});

for (const view of ["对话", "计划"] as const) {
  test(`${view}复制反馈跟随审核且忽略上一份计划迟到的复制结果`, async ({ page }) => {
    const fixture = await startReview(page);
    await fixture.evaluate(f => f.plan("A"));
    const card = view === "计划" ? await openPlanPage(page) : page.locator(".pragent-plan-card");
    const copy = card.getByRole("button", { name: /复制计划/ });
    await copy.click();
    await expect.poll(() => fixture.evaluate(f => f.copies())).toEqual(["A"]);
    await fixture.evaluate(f => f.plan("B"));
    await expect(card.getByRole("heading", { name: "B" }).or(card.locator(".pragent-plan-title").filter({hasText: "B"}))).toBeVisible();
    expect(await fixture.evaluate(f => f.finishPreviousCopy())).toBe(0);
    await expect(copy).toHaveAccessibleName("复制计划");
    const timers = await page.evaluateHandle(() => {
      const schedule = window.setTimeout.bind(window);
      const cancel = window.clearTimeout.bind(window);
      const active = new Set<number>();
      window.setTimeout = (handler, delay, ...args) => {
        // 暂停反馈复位，直接观察两次点击是否共用一个可取消的计时器。
        const id = schedule(handler, delay === 1500 ? 60_000 : delay, ...args);
        if (delay === 1500) active.add(id);
        return id;
      };
      window.clearTimeout = id => {
        if (id !== undefined) active.delete(id);
        cancel(id);
      };
      return () => [...active];
    });
    await copy.click();
    await expect(copy).toHaveAccessibleName("已复制计划");
    const first = await timers.evaluate(active => active());
    expect(first).toHaveLength(1);
    await copy.click();
    await expect.poll(() => timers.evaluate(active => active())).not.toEqual(first);
    expect(await timers.evaluate(active => active())).toHaveLength(1);
    await fixture.evaluate(f => f.plan("C"));
    await expect(copy).toHaveAccessibleName("复制计划");
    expect(await timers.evaluate(active => active())).toHaveLength(0);
  });
}
