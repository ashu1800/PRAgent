import { expect, test } from "@playwright/test";

test("project trust settings entry is removed and no trust IPC is used", async ({ page }) => {
  await page.goto("/?scenario=session");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: "软件设置", exact: true }).click();

  await expect(page.getByRole("region", { name: "项目信任" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "撤销信任", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "信任此工作区", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("config_get_project_trust");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("config_set_project_trust");
});
