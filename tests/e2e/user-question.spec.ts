import { expect, test, type Page } from "@playwright/test";

const questionForm = (page: Page) => page.getByRole("form", { name: /Agent 提问/ });
const sidebar = (page: Page) => page.locator("aside").first();

async function ask(page: Page, message = "测试问答") {
  const composer = page.locator("[data-composer-input]");
  await composer.fill(message);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const form = questionForm(page);
  await expect(form).toBeVisible();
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

test("supports text-only answers, cancelling a question, and stopping the run", async ({ page }) => {
  await page.goto("/?scenario=session");
  const form = await ask(page, "测试问答 纯文字");
  await expect(form.getByRole("radio")).toHaveCount(0);
  await form.getByRole("textbox", { name: "你的回答" }).fill("先不要调整旧入口。");
  await form.getByRole("button", { name: "提交回答" }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await ask(page);
  await form.getByRole("button", { name: "取消提问" }).click();
  await expect(form).toHaveCount(0);
  await expect(
    page
      .locator('div[class~="group/row"]')
      .filter({ hasText: "已取消提问" })
      .locator("button[aria-expanded]")
      .first()
  ).toBeVisible();
  await ask(page);
  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "agent_resolve_user_question").length)).toBe(2);
});

test("question card stays docked directly above the composer even when scrolling up", async ({ page }) => {
  await page.goto("/?scenario=long");
  const form = await ask(page);

  // Scroll the conversation all the way to the top; the docked question card must remain pinned right above the composer.
  await page.evaluate(() => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) throw new Error("scroller not found");
    el.scrollTop = 0;
  });
  await page.waitForTimeout(150);

  const formBox = await form.boundingBox();
  const composerBox = await page
    .locator(".dsw-shadow-composer")
    .filter({ has: page.locator("[data-composer-input]") })
    .boundingBox();
  expect(formBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  const gap = composerBox!.y - (formBox!.y + formBox!.height);
  expect(gap).toBeGreaterThanOrEqual(4);
  expect(gap).toBeLessThanOrEqual(16);
});
