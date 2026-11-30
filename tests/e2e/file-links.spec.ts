import { expect, test } from "@playwright/test";

test("local chat links locate and highlight source lines", async ({ page }) => {
  await page.goto("/?scenario=session&lineLinks");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.keyboard.press("Control+o");
  await page.getByRole("link", { name: "查看第 2–3 行" }).click();
  const location = page.locator('mark[data-source-line="2"]');
  await expect(location).toBeInViewport();
  await expect(location).toHaveText("// … }");
  await page.getByRole("link", { name: "定位第 2 行" }).click();
  await expect(location).toHaveText("// …");
});
