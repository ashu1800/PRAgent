import { expect, test } from "@playwright/test";

test("sidebar searches message text explicitly and jumps to a hidden historical turn", async ({ page }) => {
  await page.goto("/?scenario=long&theme=dark");
  const firstTurn = page.locator('[data-turn-id="lu0"]').first();
  await expect(page.locator('[data-turn-id="lu159"]').first()).toBeAttached();
  await expect(firstTurn).toHaveCount(0);

  const sidebar = page.getByRole("complementary").first();
  await sidebar.getByRole("button", { name: "搜索工作区或会话..." }).click();
  const input = sidebar.getByRole("textbox", { name: "搜索工作区或会话..." });
  await expect(input).toBeFocused();
  await input.fill("修复 formatDuration");
  await sidebar.getByRole("button", { name: /^修复 formatDuration/ }).click();
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("修复 formatDuration");

  await input.fill("只导出了 `value0`");
  const results = sidebar.getByRole("region", { name: "搜索消息正文" });
  await expect(results).toHaveCount(0);
  await input.press("Enter");
  await results.getByRole("button", { name: /module-0\.ts 只导出了/ }).click();
  await expect(page.getByRole("button", { name: "长会话压力测试", exact: true })).toBeVisible();
  await expect(firstTurn).toBeAttached();
  await expect(firstTurn).toBeInViewport();
  await expect(page.locator('[data-turn-id="lu159"]').first()).not.toBeInViewport();

  await input.fill("not-a-present-message");
  await sidebar.getByRole("button", { name: "搜索消息正文" }).click();
  await expect(results.getByRole("status")).toContainText("未找到匹配的消息");
});
