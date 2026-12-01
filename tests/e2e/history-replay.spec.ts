import { expect, test } from "@playwright/test";

test("editing a historical prompt forks before it without sending or overwriting the old draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const original = "`formatDuration` 处理负数和超过一分钟的时长都不对，帮我修一下并补测试。";
  const composer = page.locator("[data-composer-input]");
  await composer.fill("保留原会话里的草稿");
  await page.getByRole("button", { name: "编辑后重跑" }).first().click();
  await expect(composer).toHaveText(original);
  await expect(page.locator("[data-turn-id]")).toHaveCount(0);
  const promptCalls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((call) => call === "agent_prompt").length);
  expect(promptCalls).toBe(0);
  const originalRow = page.locator("aside").first().getByRole("button", { name: "修复 formatDuration" });
  await originalRow.click();
  await expect(originalRow).toHaveAttribute("aria-current", "page");
  await expect(composer).toHaveText("保留原会话里的草稿");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
});
