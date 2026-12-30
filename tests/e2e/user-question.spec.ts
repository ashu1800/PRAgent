import { expect, test, type Page } from "@playwright/test";

const questionForm = (page: Page) => page.getByRole("form", { name: /Agent 提问/ });
const sidebar = (page: Page) => page.locator("aside").first();

async function ask(page: Page, message = "测试问答") {
  const composer = page.locator("[data-composer-input]");
  await composer.fill(message);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const form = questionForm(page);
  await expect(form).toBeVisible();
  // The composer stays mounted while the question is pending so steering/follow-up queueing
  // (and its recovery) keep working.
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await expect(form.getByRole("button", { name: "停止生成" })).toBeVisible();
  return form;
}

test("the pending question follows its session and the answer is replayable", async ({ page }) => {
  await page.goto("/?scenario=session");
  const form = await ask(page);
  const original = sidebar(page).getByRole("button", { name: /修复 formatDuration/ });
  const other = sidebar(page).getByRole("button", { name: /重构侧边栏分组/ });
  const submit = form.getByRole("button", { name: "提交回答" });
  await expect(submit).toBeDisabled();
  await expect(form.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(original.getByLabel("等待你的回答")).toBeVisible();
  await other.click();
  await expect(other).toHaveAttribute("aria-current", "page");
  await expect(form).toHaveCount(0);
  await original.click();
  await expect(form).toBeVisible();
  await form.getByRole("radio", { name: "保持兼容" }).focus();
  await page.keyboard.press("Space");
  await form.getByRole("textbox", { name: "补充说明（选填）" }).fill("保留旧的配置入口。");
  await submit.click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await other.click();
  await original.click();
  const result = page
    .locator('div[class~="group/row"]')
    .filter({ hasText: "已回答" })
    .locator("button[aria-expanded]")
    .first();
  await result.click();
  await expect(page.getByText("保持兼容", { exact: true })).toBeVisible();
  await expect(page.getByText("保留旧的配置入口。", { exact: true })).toBeVisible();
});

test("supports multi-select answers when the question enables them", async ({ page }) => {
  await page.goto("/?scenario=session");
  const form = await ask(page, "测试问答 多选");
  await expect(form.getByRole("group", { name: "可多选" })).toBeVisible();
  await expect(form.getByRole("checkbox")).toHaveCount(2);
  await expect(form.getByRole("radio")).toHaveCount(0);

  const first = form.getByRole("checkbox", { name: /保持兼容/ });
  const second = form.getByRole("checkbox", { name: /优先精简/ });
  await first.check();
  await second.press("2");
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await second.press("2");
  await expect(first).toBeChecked();
  await expect(second).not.toBeChecked();
  await second.check();
  await form.getByRole("textbox", { name: "补充说明（选填）" }).fill("两个方向都需要考虑。");
  await form.getByRole("button", { name: "提交回答" }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);

  const result = page
    .locator('div[class~="group/row"]')
    .filter({ hasText: "已回答" })
    .locator("button[aria-expanded]")
    .first();
  await result.click();
  await expect(page.getByText("保持兼容", { exact: true })).toBeVisible();
  await expect(page.getByText("优先精简", { exact: true })).toBeVisible();
  await expect(page.getByText("两个方向都需要考虑。", { exact: true })).toBeVisible();
});

test("supports text-only answers, cancelling a question, and stopping the run", async ({ page }) => {
  await page.goto("/?scenario=session");
  let form = await ask(page, "测试问答 纯文字");
  await expect(form.getByRole("radio")).toHaveCount(0);
  await form.getByRole("textbox", { name: "你的回答" }).fill("先不要调整旧入口。");
  await form.getByRole("button", { name: "提交回答" }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  form = await ask(page);
  await form.getByRole("button", { name: "取消提问" }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await expect(
    page
      .locator('div[class~="group/row"]')
      .filter({ hasText: "已取消提问" })
      .locator("button[aria-expanded]")
      .first()
  ).toBeVisible();
  form = await ask(page);
  await form.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "agent_resolve_user_question").length)).toBe(2);
});

test("question card overlays the composer even when scrolling up", async ({ page }) => {
  await page.goto("/?scenario=long");
  const form = await ask(page);

  // Scroll the conversation all the way to the top; the docked question card must remain pinned in the bottom action seat.
  await page.evaluate(() => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) throw new Error("scroller not found");
    el.scrollTop = 0;
  });
  await page.waitForTimeout(150);

  const formBox = await form.boundingBox();
  const inputBox = await page.locator("[data-composer-input]").boundingBox();
  expect(formBox).not.toBeNull();
  expect(inputBox).not.toBeNull();
  expect(formBox!.y).toBeLessThanOrEqual(inputBox!.y);
  expect(formBox!.y + formBox!.height).toBeGreaterThanOrEqual(inputBox!.y + inputBox!.height - 1);
});

test("collapses and expands the pending question while keeping the draft answer", async ({ page }) => {
  await page.goto("/?scenario=session");
  const form = await ask(page);
  const expandedBox = await form.boundingBox();
  expect(expandedBox).not.toBeNull();

  const collapse = form.getByRole("button", { name: "收起提问" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await form.getByRole("radio", { name: "保持兼容" }).check();
  await form.getByRole("textbox", { name: "补充说明（选填）" }).fill("先看正文再决定。");

  await collapse.click();
  const expand = form.getByRole("button", { name: "展开提问" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(form.getByRole("radio")).toHaveCount(0);
  await expect(form.getByText("这次变更优先兼容还是精简？", { exact: true })).toBeVisible();
  await expect(form.getByRole("button", { name: "停止生成", exact: true })).toBeVisible();
  await expect.poll(async () => Math.round((await form.boundingBox())?.height ?? 0)).toBeLessThan(80);
  const collapsedBox = await form.boundingBox();
  expect(collapsedBox!.height).toBeLessThan(expandedBox!.height - 100);

  await expand.press("2");
  await expand.press("Control+Enter");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter(cmd => cmd === "agent_resolve_user_question"))).toEqual([]);
  await expand.click();
  await expect(form.getByRole("button", { name: "收起提问" })).toHaveAttribute("aria-expanded", "true");
  await expect(form.getByRole("radio", { name: "保持兼容" })).toBeChecked();
  await expect(form.getByRole("textbox", { name: "补充说明（选填）" })).toHaveValue("先看正文再决定。");
  await form.getByRole("button", { name: "提交回答" }).click();
  await expect(form).toHaveCount(0);
});
