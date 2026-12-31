import { expect, test, type Locator, type Page } from "@playwright/test";
import { pickOption, pickOptionByName } from "./select-helpers";

async function openProviderDraft(page: Page) {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*服务商|添加.*提供商/ }).click();
  const providerDialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await providerDialog.getByRole("textbox", { name: /API.*地址/ }).fill("http://127.0.0.1:11434/v1");
  return providerDialog;
}

const modelIds = (form: Locator) => form.getByRole("textbox", { name: "模型 ID", exact: true });
const saveButton = (form: Locator) => form.getByRole("button", { name: "保存配置", exact: true });

async function addModel(form: Locator, id: string) {
  await form.getByRole("button", { name: "添加模型", exact: true }).click();
  await modelIds(form).last().fill(id);
}

async function saveAndReopen(page: Page, form: Locator) {
  await saveButton(form).click();
  await expect(form).toHaveCount(0);
  const card = page.locator("[data-provider-card]").filter({ hasText: "127.0.0.1" });
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  return page.getByRole("dialog", { name: "编辑提供商 127.0.0.1", exact: true });
}

test("模型目录：新增时提示重复 ID，修正大小写后保留两行", async ({ page }) => {
  const form = await openProviderDraft(page);
  await addModel(form, "custom");
  await addModel(form, " custom ");
  await expect(saveButton(form)).toBeDisabled();
  await expect(form.getByText(/模型 ID 重复/).first()).toBeVisible();
  await expect(modelIds(form).first()).toHaveAttribute("aria-invalid", "true");
  await modelIds(form).last().press("Enter");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("config_save_models");
  await modelIds(form).last().fill(" Custom ");
  const editor = await saveAndReopen(page, form);
  await expect(modelIds(editor).first()).toHaveValue("custom");
  await expect(modelIds(editor).last()).toHaveValue("Custom");
});

test("模型目录：编辑时空白和重复 ID 不可保存，显式移除仍可保存空目录", async ({ page }) => {
  const form = await openProviderDraft(page);
  await addModel(form, "keep");
  await addModel(form, "other");
  const editor = await saveAndReopen(page, form);
  await modelIds(editor).last().fill("   ");
  await expect(saveButton(editor)).toBeDisabled();
  await expect(editor.getByText(/请填写模型 ID/).first()).toBeVisible();
  await modelIds(editor).last().fill(" keep ");
  await expect(modelIds(editor).last()).toHaveAttribute("aria-invalid", "true");
  await expect(saveButton(editor)).toBeDisabled();
  const remove = editor.getByRole("button", { name: "移除模型", exact: true });
  await remove.last().click();
  await expect(saveButton(editor)).toBeEnabled();
  await remove.click();
  const reopened = await saveAndReopen(page, editor);
  await expect(reopened).toBeVisible();
  await expect(modelIds(reopened)).toHaveCount(0);
});

test("模型目录：导入跳过去除首尾空白后已存在的 ID，保留手动上限", async ({ page }) => {
  const form = await openProviderDraft(page);
  await addModel(form, " mock-sonnet ");
  await form.getByLabel("上下文窗口").fill("311K");
  await form.getByRole("button", { name: "获取可用模型" }).click();
  const picker = page.getByRole("dialog", { name: "选择要导入的模型" });
  await expect(picker.getByRole("checkbox", { name: "选择 mock-sonnet" })).toBeDisabled();
  await picker.getByRole("button", { name: "导入所选（2）" }).click();
  await expect(modelIds(form)).toHaveCount(3);
  const editor = await saveAndReopen(page, form);
  await editor.getByRole("button", { name: "mock-sonnet", exact: true }).click();
  await expect(editor.getByLabel("上下文窗口")).toHaveValue("311K");
});

test("模型目录：切换绑定密钥不折叠新增行，保留手动字段并继续匹配其余能力", async ({ page }) => {
  const form = await openProviderDraft(page);
  await form.getByRole("button", { name: "+ 新增密钥" }).click();
  await addModel(form, "glm-5.3-flash");
  const image = form.getByRole("checkbox", { name: "图片", exact: true });
  await image.uncheck();
  await pickOptionByName(page, form.getByRole("combobox", { name: "API 密钥", exact: true }), "密钥 2");
  await expect(form.getByRole("button", { name: "glm-5.3-flash" })).toHaveAttribute("aria-expanded", "true");
  await modelIds(form).fill("gpt-4o-mini");
  await expect(form.getByLabel("上下文窗口")).toHaveValue("272K");
  await expect(form.getByRole("switch", { name: "推理等级" })).not.toBeChecked();
  await expect(image).not.toBeChecked();
  const editor = await saveAndReopen(page, form);
  await expect(editor.getByRole("combobox", { name: "API 密钥", exact: true })).toContainText("密钥 2");
});

test("模型目录：上下文与最大输出超出范围时保留草稿并阻止保存", async ({ page }) => {
  const form = await openProviderDraft(page);
  await addModel(form, "limits");
  const context = form.getByLabel("上下文窗口");
  const max = form.getByLabel("最大输出 token 数");
  await context.fill("4294967296");
  await max.fill("5000M");
  await max.press("Tab");
  await expect(saveButton(form)).toBeDisabled();
  await expect(context).toHaveAttribute("aria-invalid", "true");
  await expect(max).toHaveValue("5000M");
  await form.getByRole("button", { name: "limits", exact: true }).click();
  await expect(saveButton(form)).toBeDisabled();
  await form.getByRole("button", { name: "limits", exact: true }).click();
  await context.fill("4,294,967,295");
  await expect(saveButton(form)).toBeDisabled();
  await max.fill("0.0001K");
  await expect(max).toHaveAttribute("aria-invalid", "true");
  await max.fill("1.5M");
  const editor = await saveAndReopen(page, form);
  await editor.getByRole("button", { name: "limits", exact: true }).click();
  await expect(editor.getByLabel("上下文窗口")).toHaveValue("4294967295");
  await expect(editor.getByLabel("最大输出 token 数")).toHaveValue("1500K");
  await editor.getByLabel("最大输出 token 数").fill("0");
  await expect(saveButton(editor)).toBeDisabled();
  await editor.getByRole("button", { name: "移除模型", exact: true }).click();
  await expect(saveButton(editor)).toBeEnabled();
});

test("模型目录：地址预览与保存采用同一校验，允许编码后的路径", async ({ page }) => {
  const form = await openProviderDraft(page);
  const address = form.getByRole("textbox", { name: "API 地址" });
  for (const invalid of ["http://127.0.0.1/test path", "http://127.0.0.1\\v1", "http:///127.0.0.1/v1"]) {
    await address.fill(invalid);
    await expect(form.getByRole("button", { name: "获取可用模型" })).toBeDisabled();
    await expect(saveButton(form)).toBeDisabled();
  }
  await address.fill(" http://127.0.0.1/test%20path/ ");
  const editor = await saveAndReopen(page, form);
  const saved = editor.getByRole("textbox", { name: "API 地址" });
  await expect(saved).toHaveValue("http://127.0.0.1/test%20path/");
  await saved.fill("http://127.0.0.1/test path");
  await expect(saveButton(editor)).toBeDisabled();
  await saved.fill("");
  await expect(saveButton(editor)).toBeDisabled();
});

for (const field of ["最大输出 token 数", "low 的 API 参数值"]) {
  test(`模型目录：只浏览${field}不会提示放弃修改`, async ({ page }) => {
    await page.goto("/?scenario=session");
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "模型管理", exact: true }).click();
    await settings.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
    await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();
    if (field.includes("API")) await editor.getByRole("button", { name: field }).click();
    await editor.getByRole("textbox", { name: field }).press("Tab");
    await expect(editor.getByText("有未保存的更改")).toHaveCount(0);
    await editor.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });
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
