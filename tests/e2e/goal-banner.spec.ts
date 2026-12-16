import { expect, test } from "@playwright/test";

test("dismisses the goal banner once the goal is complete", async ({ page }) => {
  await page.goto("/?scenario=session&goal=complete");
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await expect(page.locator(`[data-task-reminder*='"kind":"goal"']`)).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await expect(page.locator(`[data-task-reminder*='"kind":"goal"']`)).toHaveCount(0);
});

test("keeps the goal banner visible while the goal is active", async ({ page }) => {
  await page.goto("/?scenario=session&dock=both");
  const goalCard = page.locator(`[data-task-reminder*='"kind":"goal"']`);
  await expect(goalCard).toBeVisible();
  await expect(goalCard.getByText("优化任务树与目标卡片的复合展示布局")).toBeVisible();
});
