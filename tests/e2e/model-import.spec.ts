import { expect, test } from "@playwright/test";
import { pickOption } from "./select-helpers";

async function openProviderDraft(page: import("@playwright/test").Page) {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*服务商|添加.*提供商/ }).click();
  const providerDialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await providerDialog.getByRole("textbox", { name: /API.*地址/ }).fill("http://127.0.0.1:11434/v1");
  return providerDialog;
}

test("GPT model defaults to 272K without overriding chosen context limits", async ({ page }) => {
  const form = await openProviderDraft(page);
  await form.getByRole("textbox", { name: "显示名称", exact: true }).fill("GPT Gateway");
  await form.getByRole("textbox", { name: /API.*地址/ }).fill("https://gpt.example.invalid/v1");
  await form.getByRole("button", { name: "添加模型", exact: true }).click();
  const modelId = form.getByRole("textbox", { name: "模型 ID", exact: true });
  const context = form.getByLabel("上下文窗口");
  await modelId.fill("openai/gpt-6.3-astra");
  await expect(context).toHaveValue("272K");
  await context.fill("300K");
  await modelId.fill("openai/gpt-6.3-astra-fast");
  await expect(context).toHaveValue("300K");
  await form.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(form).toHaveCount(0);

  const card = page.locator("[data-provider-card]").filter({ hasText: "GPT Gateway" });
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 GPT Gateway" });
  const manual = editor.getByRole("button", { name: "openai/gpt-6.3-astra-fast", exact: true });
  await manual.click();
  await expect(editor.getByLabel("上下文窗口")).toHaveValue("300K");
  await manual.click();
  await editor.getByRole("button", { name: "获取可用模型" }).click();
  await page.getByRole("dialog", { name: "选择要导入的模型" }).getByRole("button", { name: "导入所选（2）" }).click();
  for (const [id, limit] of [["gpt-6.2-sol", "272K"], ["gpt-6.1-terra", "350K"]]) {
    const model = editor.getByRole("button", { name: id, exact: true });
    await model.click();
    await expect(editor.getByLabel("上下文窗口")).toHaveValue(limit);
    await model.click();
  }
});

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


test("多密钥先选择再获取，导入绑定所选密钥并沿用其协议", async ({ page }) => {
  const form = await openProviderDraft(page);
  await form.getByRole("textbox", { name: "显示名称", exact: true }).fill("Key Routes");
  await form.getByLabel("API 密钥", { exact: true }).fill("draft-one");
  await form.getByRole("button", { name: "+ 新增密钥" }).click();
  await form.getByLabel("密钥名称 2").fill("Team B");
  await form.getByLabel("API 密钥 2", { exact: true }).fill("draft-two");
  await pickOption(page, form.getByRole("combobox", { name: "密钥 1 的兼容协议" }), "google-generative-ai");
  await pickOption(page, form.getByRole("combobox", { name: "密钥 2 的兼容协议" }), "openai-responses");
  const requests = await page.evaluateHandle(() => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const orig = ipc.invoke.bind(ipc);
    const seen: unknown[] = [];
    ipc.invoke = async (cmd, args) => {
      if (cmd === "config_fetch_models") seen.push({
        api: args?.api, keyId: args?.keyId, draft: args?.apiKey === "draft-two" ? "second" : args?.apiKey ? "other" : "none",
      });
      return orig(cmd, args);
    };
    return seen;
  });
  const fetchButton = form.getByRole("button", { name: "获取可用模型" });
  const chooser = page.getByRole("group", { name: "选择要使用的密钥" });
  await fetchButton.click();
  await chooser.getByRole("button", { name: "取消" }).click();
  await expect(chooser).toHaveCount(0);
  await fetchButton.click();
  await expect(chooser.getByRole("button", { name: /默认密钥.*Google Gemini/ })).toBeVisible();
  expect(await requests.jsonValue()).toEqual([]);
  await chooser.getByRole("button", { name: /Team B.*OpenAI Responses/ }).click();
  await page.getByRole("dialog", { name: "选择要导入的模型" }).getByRole("button", { name: /导入所选/ }).click();
  const bound = form.getByRole("combobox", { name: "API 密钥", exact: true }).first();
  await expect(bound).toContainText("Team B");
  const keyId = await bound.getAttribute("data-value");
  expect(keyId).toMatch(/^key-/);
  expect(await requests.jsonValue()).toEqual([{ api: "openai-responses", keyId, draft: "second" }]);
  await form.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(form).toHaveCount(0);
  await page.locator("[data-provider-card]").filter({ hasText: "Key Routes" }).getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Key Routes" });
  await expect(editor.getByRole("combobox", { name: "密钥 1 的兼容协议" })).toHaveAttribute("data-value", "google-generative-ai");
  await expect(editor.getByRole("combobox", { name: "密钥 2 的兼容协议" })).toHaveAttribute("data-value", "openai-responses");
  await editor.getByRole("button", { name: "Mock Sonnet" }).click();
  await expect(editor.getByText("POST http://127.0.0.1:11434/v1/responses", { exact: true })).toBeVisible();
  await editor.getByRole("button", { name: "获取可用模型" }).click();
  await chooser.getByRole("button", { name: /Team B/ }).click();
  await expect(page.getByRole("dialog", { name: "选择要导入的模型" })).toBeVisible();
  expect(await requests.jsonValue()).toEqual([
    { api: "openai-responses", keyId, draft: "second" },
    { api: "openai-responses", keyId, draft: "none" },
  ]);
});
