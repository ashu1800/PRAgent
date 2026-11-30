import { expect, test, type Page } from "@playwright/test";

async function openFallbackSettings(page: Page) {
  await page.locator("aside").first().getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("button", { name: "模型", exact: true }).click();
  await dialog.getByText("工作区备用模型", { exact: true }).click();
  return dialog;
}

test("fallback is opt-in, shows the actual model, and leaves the main selection intact", async ({ page }) => {
  await page.goto("/?scenario=session&presets=1");
  const settings = await openFallbackSettings(page);
  const route = settings.getByRole("combobox", { name: "备用路由" });
  const save = settings.getByRole("button", { name: "保存备用路由" });
  await expect(route).toHaveValue("");
  await expect(save).toBeDisabled();
  await route.selectOption({ label: "Mock Fast · mock/mock-fast" });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();

  await page.locator("[data-composer-input]").fill("测试备用模型");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "mock/mock-sonnet → mock/mock-fast" })).toBeVisible();
  await expect(page.getByText("实际模型：mock/mock-fast", { exact: true })).toBeVisible();
  await expect(page.locator('button[aria-haspopup="menu"]').filter({ hasText: "Mock Sonnet" })).toBeVisible();

  await openFallbackSettings(page);
  await expect(route).toHaveValue('["mock","mock-fast"]');
  await route.selectOption("");
  await save.click();
  await expect(save).toBeDisabled();
  await expect(route).toHaveValue("");
});
