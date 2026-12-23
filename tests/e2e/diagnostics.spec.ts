import { expect, test } from "@playwright/test";

test("saved provider settings offer model catalog fetching without probes", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await expect(editor.getByRole("button", { name: "获取可用模型" })).toBeEnabled();
  await expect(editor.getByRole("button", { name: "测试连接" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "测试生成" })).toHaveCount(0);
});
