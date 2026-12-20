import { expect, test } from "@playwright/test";

async function openProviderDraft(page: import("@playwright/test").Page) {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*服务商|添加.*提供商/ }).click();
  const providerDialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await providerDialog.getByRole("textbox", { name: /API.*地址/ }).fill("http://127.0.0.1:11434/v1");
  return providerDialog;
}

test("fetched models wait for an explicit selection instead of filling the config", async ({ page }) => {
  const providerDialog = await openProviderDraft(page);
  const emptyCatalog = providerDialog.getByText("模型选择器中将不显示任何模型；目录外 ID 仍可直接发送。");

  await providerDialog.getByRole("button", { name: "获取可用模型" }).click();
  const dialog = page.getByRole("dialog", { name: "选择要导入的模型" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("获取到 3 个模型，确认后才会写入配置。")).toBeVisible();
  // Nothing is imported while the dialog is open.
  await expect(emptyCatalog).toBeVisible();
  await expect(providerDialog.getByRole("button", { name: "Mock Defaults" })).toHaveCount(0);

  const largeModel = dialog.getByRole("checkbox", { name: "选择 mock-large" });
  await expect(largeModel).toBeChecked();
  await largeModel.uncheck();
  await dialog.getByRole("button", { name: "导入所选（2）", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(providerDialog.getByText("已导入 2 个模型")).toBeVisible();
  await expect(providerDialog.getByRole("button", { name: "Mock Defaults" })).toBeVisible();
  await expect(providerDialog.getByRole("button", { name: "Mock Sonnet" })).toBeVisible();
  await expect(providerDialog.getByRole("button", { name: "Mock Large" })).toHaveCount(0);

  // Models without catalog limits fall back to 500K context / 128K output.
  await providerDialog.getByRole("button", { name: "Mock Defaults" }).click();
  await expect(providerDialog.getByLabel("上下文窗口")).toHaveValue("500K");
  await expect(providerDialog.getByLabel("最大输出 token 数")).toHaveValue("128K");
  await expect(providerDialog.getByRole("checkbox", { name: "图片", exact: true })).not.toBeChecked();
  await expect(providerDialog.getByRole("switch", { name: "推理等级" })).not.toBeChecked();
  await providerDialog.getByRole("button", { name: "Mock Defaults" }).click();

  // Catalog-provided limits are preserved.
  await providerDialog.getByRole("button", { name: "Mock Sonnet" }).click();
  await expect(providerDialog.getByLabel("上下文窗口")).toHaveValue("200K");
  await expect(providerDialog.getByLabel("最大输出 token 数")).toHaveValue("32K");
  await expect(providerDialog.getByRole("checkbox", { name: "图片", exact: true })).toBeChecked();
  await expect(providerDialog.getByRole("switch", { name: "推理等级" })).toBeChecked();
  await expect(providerDialog.getByRole("combobox", { name: "档位 1" })).toHaveAttribute("data-value", "low");
  await providerDialog.getByRole("button", { name: "Mock Sonnet" }).click();

  // A second fetch only offers what is still missing and marks imported models.
  await providerDialog.getByRole("button", { name: "获取可用模型" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("已添加")).toHaveCount(2);
  await expect(dialog.getByRole("checkbox", { name: "选择 mock-sonnet" })).toBeDisabled();
  await expect(dialog.getByRole("checkbox", { name: "选择 mock-large" })).toBeChecked();
  await dialog.getByRole("button", { name: /导入所选/ }).click();
  await providerDialog.getByRole("button", { name: "Mock Large" }).click();
  await expect(providerDialog.getByLabel("上下文窗口")).toHaveValue("1000K");
  await expect(providerDialog.getByLabel("最大输出 token 数")).toHaveValue("64K");

  // Fetching alone never writes the provider to disk.
  expect(
    await page.evaluate(() =>
      (window.__PRAGENT_MOCK__?.calls ?? []).some(
        (call) => call === "config_save_models" || call === "config_save_auth_key"
      )
    )
  ).toBe(false);
});
