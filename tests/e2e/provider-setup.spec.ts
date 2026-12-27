import { expect, test } from "@playwright/test";
import { pickOption, pickOptionByName } from "./select-helpers";

test("lists enabled providers first and reorders them after switching their status", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  for (const name of ["Zeta", "Alpha"]) {
    await settings.getByRole("button", { name: "添加自定义提供商", exact: true }).click();
    const form = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
    await expect(form.getByRole("textbox", { name: "Provider ID", exact: true })).toHaveCount(0);
    await form.getByRole("textbox", { name: "显示名称", exact: true }).fill(name);
    await form.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://example.invalid/v1");
    await form.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(form).toHaveCount(0);
  }

  const toggle = (name: string) => settings.getByRole("switch", { name: `启用 ${name}`, exact: true });
  const orderedProviders = () => settings.getByRole("switch", { name: /^启用 / }).evaluateAll((switches) =>
    switches.map((el) => el.getAttribute("aria-label")),
  );

  await toggle("Alpha").click();
  await expect(toggle("Alpha")).not.toBeChecked();
  await expect.poll(orderedProviders).toEqual(["启用 Mock", "启用 Zeta", "启用 Alpha"]);

  await toggle("Zeta").click();
  await expect(toggle("Zeta")).not.toBeChecked();
  await expect.poll(orderedProviders).toEqual(["启用 Mock", "启用 Alpha", "启用 Zeta"]);

  await toggle("Alpha").click();
  await expect(toggle("Alpha")).toBeChecked();
  await expect.poll(orderedProviders).toEqual(["启用 Alpha", "启用 Mock", "启用 Zeta"]);
});

test("switches provider layouts and collapses enabled groups", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/?scenario=session&theme=light&multiProviders");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  const addProvider = settings.getByRole("button", { name: "添加自定义提供商", exact: true });
  await expect(addProvider).toHaveText("");
  await expect(addProvider).toBeVisible();
  await expect(settings.locator("[data-provider-layout]")).toHaveAttribute("data-provider-layout", "list");

  await settings.getByRole("button", { name: "卡片布局", exact: true }).click();
  await expect(settings.locator("[data-provider-layout]")).toHaveAttribute("data-provider-layout", "cards");
  await expect(settings.locator("[data-provider-layout] #provider-group-enabled")).toBeVisible();

  const disabledGroup = settings.locator('[data-provider-group="disabled"]');
  const disabledToggle = disabledGroup.getByRole("button").first();
  await expect(disabledToggle).toHaveAttribute("aria-expanded", "true");
  await disabledToggle.click();
  await expect(disabledToggle).toHaveAttribute("aria-expanded", "false");
  await expect(disabledGroup.locator('[id="provider-group-disabled"]')).toBeHidden();
});


test("manual provider setup supports model catalog import and creation", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*服务商|添加.*提供商/ }).click();
  const providerDialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  const modelFetch = providerDialog.getByRole("button", { name: "获取可用模型" });
  const calls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);

  await expect(providerDialog.getByText(/连接中转站、自部署服务/)).toHaveCount(0);
  await expect(providerDialog.getByRole("combobox", { name: "配置模板" })).toHaveCount(0);
  await expect(providerDialog.getByRole("textbox", { name: "Provider ID", exact: true })).toHaveCount(0);
  await providerDialog.getByRole("textbox", { name: "显示名称", exact: true }).fill("Ollama");
  await providerDialog.getByRole("textbox", { name: "API 地址", exact: true }).fill("http://127.0.0.1:11434/v1");
  await expect(providerDialog.getByRole("combobox", { name: "API 协议", exact: true })).toHaveAttribute("data-value", "openai-completions");
  await expect(providerDialog.getByText("POST http://127.0.0.1:11434/v1/chat/completions", { exact: true })).toBeVisible();
  const testConnection = providerDialog.getByRole("button", { name: "测试连接" });
  await testConnection.click();
  await expect(providerDialog.getByRole("status")).toContainText("未验证生成能力");
  await expect(page.getByRole("dialog", { name: "选择要导入的模型" })).toHaveCount(0);
  await expect(providerDialog.getByRole("textbox", { name: "模型 ID" })).toHaveCount(0);
  expect((await calls()).filter((name) => name === "config_fetch_models")).toHaveLength(1);
  expect(await calls()).not.toContain("agent_prompt");
  await expect(providerDialog.getByRole("button", { name: "测试生成" })).toHaveCount(0);
  await modelFetch.click();
  const importDialog = page.getByRole("dialog", { name: "选择要导入的模型" });
  await expect(importDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(importDialog).toHaveCount(0);
  await expect(modelFetch).toBeFocused();
  await modelFetch.click();
  await importDialog.getByRole("button", { name: /导入所选/ }).click();
  await expect(importDialog).toHaveCount(0);
  await expect(providerDialog.getByRole("textbox", { name: "模型 ID" })).toHaveCount(3);
  await expect(providerDialog.getByRole("textbox", { name: "模型 ID" }).first()).toHaveValue("mock-sonnet");
  const ipcCalls = await calls();
  expect(ipcCalls).toContain("config_fetch_models");
  expect(ipcCalls).not.toContain("config_save_models");
  expect(ipcCalls).not.toContain("config_save_auth_key");

  await providerDialog.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(providerDialog).toHaveCount(0);
  await expect(settings.getByRole("switch", { name: "启用 Ollama" })).toBeChecked();
  expect(await calls()).toContain("config_save_models");
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: /Mock Sonnet/ }).click();
  const ollamaModel = page.getByRole("menu").getByRole("menuitemradio", { name: /Mock Sonnet Ollama/ });
  await expect(ollamaModel).toHaveAttribute("title", /^Ollama \/ mock-sonnet ·/);
  await expect(ollamaModel).not.toContainText(/custom-\d+/);
  await page.keyboard.press("Escape");

  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await expect(palette).toBeVisible();
  await palette.getByRole("combobox", { name: "命令面板", exact: true }).fill("Ollama mock-sonnet");
  const option = palette.getByRole("option", { name: /Mock Sonnet/ });
  await expect(option).toContainText("Ollama/mock-sonnet");
  await expect(option).not.toContainText(/custom-\d+/);
});

for (const theme of ["light", "dark"] as const) {
  test(`add provider dialog requires explicit dismissal in ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 500 });
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "模型管理", exact: true }).click();
    const addButton = settings.getByRole("button", { name: "添加自定义提供商", exact: true });
    await addButton.click();

    const dialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
    const displayName = dialog.getByRole("textbox", { name: "显示名称", exact: true });
    const close = dialog.getByRole("button", { name: "关闭", exact: true });
    await expect(dialog.getByRole("button", { name: "保存配置", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "取消", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Provider ID" })).toHaveCount(0);
    await expect(settings.getByRole("textbox", { name: "Provider ID" })).toHaveCount(0);
    await expect(dialog).toHaveCSS("background-color", await settings.evaluate((el) => getComputedStyle(el).backgroundColor));
    await expect(displayName).toBeFocused();
    await displayName.fill("remember-draft");
    await page.mouse.click(5, 5);
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+,");
    await expect(displayName).toHaveValue("remember-draft");
    await expect(displayName).toBeFocused();
    await expect(settings).toBeVisible();

    await dialog.getByRole("button", { name: "添加模型", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(addButton).toBeFocused();

    await addButton.click();
    await expect(displayName).toHaveValue("");
    await close.click();
    await expect(dialog).toHaveCount(0);
    await expect(settings).toBeVisible();
  });
}

test("edit provider keeps its draft until it is saved or explicitly discarded", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 500 });
  await page.goto("/?scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  const edit = settings.getByRole("button", { name: "编辑", exact: true });
  const editor = page.getByRole("dialog", { name: /^编辑提供商 / });
  const name = editor.getByRole("textbox", { name: "显示名称", exact: true }).and(editor.locator("[data-dialog-autofocus]"));
  await edit.click();
  await expect(settings.getByRole("textbox", { name: "显示名称", exact: true })).toHaveCount(0);
  await expect(editor).toHaveCSS("background-color", await settings.evaluate((el) => getComputedStyle(el).backgroundColor));
  await expect(name).toBeFocused();
  await name.fill("未保存的名称");
  const key = editor.getByLabel("API 密钥 (auth.json)", { exact: true });
  await key.fill("mock-key");
  await editor.getByRole("button", { name: "保存密钥", exact: true }).click();
  await expect(key).toHaveValue("");
  await expect(name).toHaveValue("未保存的名称");
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls).toContain("config_save_auth_key");
  expect(calls).not.toContain("config_save_models");
  await page.mouse.click(5, 5);
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+,");
  await expect(name).toHaveValue("未保存的名称");

  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  const discard = page.getByRole("alertdialog", { name: "放弃未保存的修改？" });
  await discard.getByRole("button", { name: "继续编辑" }).click();
  await expect(name).toHaveValue("未保存的名称");
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await discard.getByRole("button", { name: "放弃修改" }).click();
  await expect(editor).toHaveCount(0);
  await expect(edit).toBeFocused();

  await edit.click();
  await expect(name).toHaveValue("Mock");
  await name.fill("已保存的名称");
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(settings.getByRole("switch", { name: "启用 已保存的名称" })).toBeChecked();
  await expect(edit).toBeFocused();
});

test("provider switch saves independently of edits and updates the model picker", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const openSettings = () => page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await openSettings();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  const toggle = settings.getByRole("switch", { name: "启用 Mock" });
  const edit = settings.getByRole("button", { name: "编辑", exact: true });
  const remove = settings.getByRole("button", { name: "删除提供商 Mock" });
  await expect(edit).toHaveText("");
  await expect(remove).toHaveText("");
  await expect(toggle).toBeChecked();
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await edit.click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await expect(editor.getByRole("button", { name: "获取可用模型" })).toBeEnabled();
  await expect(editor.getByRole("button", { name: "Mock Sonnet", exact: true })).toBeVisible();
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await settings.getByRole("button", { name: "关闭", exact: true }).click();

  const unavailable = page.getByText("模型 mock/mock-sonnet 不可用，请重新选择。", { exact: true });
  await expect(unavailable).toBeVisible();
  await page.getByRole("button", { name: "未配置模型", exact: true }).click();
  await expect(page.getByRole("menu").getByRole("menuitemradio", { name: /Mock Sonnet/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await openSettings();
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(unavailable).toHaveCount(0);
  await page.getByRole("button", { name: /Mock Sonnet/ }).click();
  await expect(page.getByRole("menu").getByRole("menuitemradio", { name: /Mock Sonnet/ })).toBeVisible();
});


test("providers created at the same timestamp get distinct hidden IDs", async ({ page }) => {
  const now = new Date("2026-01-15T00:00:00Z");
  await page.clock.setFixedTime(now);
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  for (const [hostname, name] of [["gateway.example", ""], ["other.example", "Second Provider"]]) {
    await settings.getByRole("button", { name: "添加自定义提供商", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
    await expect(dialog.getByText("Provider ID", { exact: true })).toHaveCount(0);
    await dialog.getByRole("textbox", { name: "显示名称", exact: true }).fill(name);
    await dialog.getByRole("textbox", { name: "API 地址", exact: true }).fill(`https://${hostname}/v1`);
    await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }

  const providers = await page.evaluate(async () => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke(command: string): Promise<import("../../src/types/ipc").ConfigBundle> } }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).modelsConfig.providers;
  });
  const id = `custom-${now.getTime()}`;
  expect(providers[id]).toMatchObject({ name: "gateway.example", baseUrl: "https://gateway.example/v1" });
  expect(providers[`${id}-1`]).toMatchObject({ name: "Second Provider", baseUrl: "https://other.example/v1" });
  expect(providers.mock).toBeDefined();
});

test("advanced provider options save headers and protocol compatibility", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*提供商/ }).click();
  const dialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await dialog.getByRole("textbox", { name: "显示名称", exact: true }).fill("Advanced Gateway");
  await dialog.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://gateway.example/v1");
  const advanced = dialog.getByRole("button", { name: "高级设置" });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await advanced.press("Enter");
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByText(/明文保存在 models\.json/)).toBeVisible();
  const statusCodes = dialog.getByRole("textbox", { name: "触发自定义重试的 HTTP 错误码" });
  const statusRetries = dialog.getByRole("spinbutton", { name: "匹配后的最大重试次数" });
  await statusCodes.fill("400,,503");
  await statusRetries.fill("2");
  await expect(dialog.getByRole("button", { name: "保存配置", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("alert")).toContainText("HTTP 状态码");
  await statusCodes.fill("400, 429, 503, 429");
  await expect(dialog.getByRole("button", { name: "保存配置", exact: true })).toBeEnabled();
  await statusRetries.fill("2");
  await dialog.getByRole("button", { name: "添加请求头" }).click();
  const headerName = dialog.getByRole("textbox", { name: "请求头名称 1" });
  const headerValue = dialog.getByRole("textbox", { name: "请求头值 1" });
  await headerValue.fill("tenant-a");
  await headerName.fill("Invalid Header");
  await expect(dialog.getByRole("alert")).toContainText("有效且不重复的请求头名称");
  await expect(dialog.getByRole("button", { name: "保存配置", exact: true })).toBeDisabled();
  await headerName.clear();
  await expect(headerValue).toHaveValue("tenant-a");
  await headerName.fill("X-Gateway");
  await pickOption(page, dialog.getByRole("combobox", { name: "发送 API 密钥认证头" }), "off");
  await pickOption(page, dialog.getByRole("combobox", { name: "输出 token 参数字段" }), "max_completion_tokens");
  await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const providerCard = settings.locator("[data-provider-card]").filter({ hasText: "Advanced Gateway" });
  await providerCard.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Advanced Gateway", exact: true });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("button", { name: "高级设置" })).toBeVisible();
  await editor.getByRole("button", { name: "高级设置" }).click();
  await expect(editor.getByRole("textbox", { name: "触发自定义重试的 HTTP 错误码" })).toHaveValue("400, 429, 503");
  await expect(editor.getByRole("spinbutton", { name: "匹配后的最大重试次数" })).toHaveValue("2");
  await editor.getByRole("button", { name: "添加请求头" }).click();
  await expect(editor.getByRole("button", { name: "保存配置", exact: true })).toBeDisabled();
  await editor.getByRole("textbox", { name: "请求头名称 2" }).fill("X-Region");
  await editor.getByRole("textbox", { name: "请求头值 2" }).fill("west");
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  const discard = page.getByRole("alertdialog", { name: "放弃未保存的修改？" });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "继续编辑" }).click();
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = await page.evaluate(async () => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke(command: string): Promise<import("../../src/types/ipc").ConfigBundle> } }).__TAURI_INTERNALS__;
    const providers = (await ipc.invoke("config_get_state")).modelsConfig.providers;
    return Object.values(providers).find((provider) => provider.headers?.["X-Gateway"] === "tenant-a")!;
  });
  expect(saved.headers).toEqual({ "X-Gateway": "tenant-a", "X-Region": "west" });
  expect(saved.authHeader).toBe(false);
  expect(saved.compat?.maxTokensField).toBe("max_completion_tokens");
  expect(saved.retryStatusCodes).toEqual([400, 429, 503]);
  expect(saved.retryStatusMaxRetries).toBe(2);
});

test("key storage failure can be retried without recreating provider settings", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*提供商/ }).click();
  const dialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await dialog.getByRole("textbox", { name: "显示名称", exact: true }).fill("Recovery Provider");
  await dialog.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://gateway.example/v1");
  await dialog.getByLabel("API 密钥", { exact: true }).fill("secret-key");
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.failAuthSaveOnce = true; });
  await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("配置已创建");
  await expect(dialog.getByRole("textbox", { name: "Provider ID", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("textbox", { name: "API 地址", exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("API 密钥", { exact: true })).toHaveValue("secret-key");
  const configSaves = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls.filter((call) => call === "config_save_models").length);
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.failAuthSaveOnce = true; });
  await dialog.getByRole("button", { name: "重试保存密钥" }).click();
  await expect(dialog.getByRole("status")).toContainText("配置已创建");
  await expect(dialog.getByRole("alert")).toContainText("模拟密钥存储失败");
  await expect(dialog.getByLabel("API 密钥", { exact: true })).toHaveValue("secret-key");
  const editor = page.getByRole("dialog", { name: "编辑提供商 Recovery Provider", exact: true });
  await dialog.getByRole("button", { name: "继续编辑" }).click();
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel("API 密钥 (auth.json)", { exact: true })).toHaveValue("secret-key");
  await editor.getByRole("button", { name: "保存密钥", exact: true }).click();
  await expect(editor.getByLabel("API 密钥 (auth.json)", { exact: true })).toHaveValue("");
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls);
  expect(calls.filter((call) => call === "config_save_models")).toHaveLength(configSaves);
  expect(calls.filter((call) => call === "config_save_auth_key")).toHaveLength(3);
});

test("空停用供应商分组默认隐藏，停用供应商后才显示", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  await expect(settings.locator('[data-provider-group="disabled"]')).toHaveCount(0);
  await expect(settings.getByRole("button", { name: /已禁用供应商/ })).toHaveCount(0);
  await settings.getByRole("switch", { name: "启用 Mock", exact: true }).click();
  const disabledGroup = settings.locator('[data-provider-group="disabled"]');
  await expect(disabledGroup).toHaveCount(1);
  await expect(disabledGroup.getByRole("button", { name: /已禁用供应商.*1/ })).toBeVisible();
});

test("模型管理标题与导航一致，搜索定位供应商配置和参考库但不自动打开弹窗", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  const heading = settings.getByRole("heading", { level: 1 });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveText("模型管理");

  const search = settings.getByPlaceholder(/搜索设置/);
  const match = settings.locator("[data-search-match]");
  await search.fill("API Key");
  await search.press("Enter");
  await expect(match).toHaveAttribute("data-setting", "model.credentials");
  await expect(match).toBeInViewport();
  await expect(match.getByRole("button", { name: "编辑", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("dialog", { name: "添加自定义提供商", exact: true })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: /^编辑提供商/ })).toHaveCount(0);

  const library = settings.locator('[data-setting="model.fingerprint"]');
  await expect(library).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByRole("button", { name: "检查参考库更新", exact: true })).toHaveCount(0);
  await search.fill("参考库");
  await search.press("Enter");
  await expect(match).toHaveAttribute("data-setting", "model.fingerprint");
  await expect(match).toHaveAttribute("aria-expanded", "true");
  await expect(match).toBeInViewport();
  await expect(settings.getByRole("button", { name: "检查参考库更新", exact: true })).toBeVisible();
  await search.clear();
  await expect(settings.locator("[data-search-match]")).toHaveCount(0);
  await expect(library).toHaveAttribute("aria-expanded", "false");
});

test("model catalog rows keep key selector, expand and remove controls on one line", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  // 编辑内置 Mock 提供商，默认已有模型列表
  const mockCard = settings.locator("[data-provider-card]").filter({ hasText: "Mock" }).first();
  await mockCard.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: /^编辑提供商/ });
  await expect(editor).toBeVisible();

  const firstIdInput = editor.getByRole("textbox", { name: "模型 ID", exact: true }).first();
  const keySelect = editor.getByRole("combobox", { name: "API 密钥", exact: true });

  const rowMetrics = () => firstIdInput.evaluate((input) => {
    const grid = input.parentElement!;
    const rects = Array.from(grid.children).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        label: el.getAttribute("aria-label"),
        expanded: el.getAttribute("aria-expanded"),
        x: r.x,
        centerY: r.y + r.height / 2,
        width: r.width,
      };
    });
    const listContainer = grid.parentElement!.parentElement!;
    const header = listContainer.firstElementChild!;
    const headerId = header.children[1].getBoundingClientRect();
    const headerName = header.children[2].getBoundingClientRect();
    return { rects, headerIdX: headerId.x, headerNameX: headerName.x };
  });

  const assertSingleLine = (m: Awaited<ReturnType<typeof rowMetrics>>, expectedCount: number) => {
    expect(m.rects).toHaveLength(expectedCount);
    const firstCenterY = m.rects[0].centerY;
    for (const cell of m.rects) {
      expect(Math.abs(cell.centerY - firstCenterY)).toBeLessThan(2);
    }
    const last = m.rects[m.rects.length - 1];
    const secondLast = m.rects[m.rects.length - 2];
    expect(last.label).toBe("移除模型");
    expect(secondLast.expanded).not.toBeNull();
    expect(last.x).toBeGreaterThan(secondLast.x);
    expect(secondLast.x).toBeGreaterThan(m.rects[1].x);
  };

  // 单密钥：5 列，不显示密钥下拉框
  await expect(keySelect).toHaveCount(0);
  const single = await rowMetrics();
  assertSingleLine(single, 5);
  expect(Math.abs(single.headerIdX - single.rects[1].x)).toBeLessThan(2);
  expect(Math.abs(single.headerNameX - single.rects[2].x)).toBeLessThan(2);

  // 新增第二把密钥：6 列，密钥下拉框、展开按钮、删除按钮全部在同一行
  await editor.getByRole("button", { name: "+ 新增密钥" }).click();
  await expect(keySelect.first()).toBeVisible();
  const multi = await rowMetrics();
  assertSingleLine(multi, 6);
  expect(multi.rects[3].role).toBe("combobox");
  expect(multi.rects[3].width).toBeGreaterThanOrEqual(100);
  expect(Math.abs(multi.headerIdX - multi.rects[1].x)).toBeLessThan(2);
  expect(Math.abs(multi.headerNameX - multi.rects[2].x)).toBeLessThan(2);
});

test("additional api keys save under their own keyId without overwriting the default key", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).waitFor();

  // Simulate auth.json storage on top of the browser mock so key overwrites/deletions surface.
  await page.evaluate(() => {
    type AuthStoreMap = Record<string, string>;
    const win = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      __TEST_AUTH_STORE__: AuthStoreMap;
    };
    const store: AuthStoreMap = {};
    win.__TEST_AUTH_STORE__ = store;
    const internals = win.__TAURI_INTERNALS__;
    const orig = internals.invoke.bind(internals);

    internals.invoke = async (cmd, args) => {
      if (cmd === "config_save_auth_key") {
        const a = args as { provider: string; apiKey: string | null; keyId?: string | null };
        const entry = a.keyId ? `${a.provider}::key:${a.keyId}` : a.provider;
        if (a.apiKey === null) delete store[entry];
        else store[entry] = a.apiKey;
        return null;
      }
      const res = await orig(cmd, args);
      if (cmd === "config_get_state" && res && typeof res === "object") {
        const bundle = res as import("../../src/types/ipc").ConfigBundle;
        const modelsConfig: import("../../src/types/ipc").ModelsConfig = {
          ...bundle.modelsConfig,
          providers: { ...bundle.modelsConfig.providers },
        };
        for (const [pid, prov] of Object.entries(modelsConfig.providers)) {
          const apiKeys = (prov.apiKeys ?? []).map((k) => ({
            ...k,
            hasApiKey: Boolean(store[k.id === "default" ? pid : `${pid}::key:${k.id}`]),
          }));
          modelsConfig.providers[pid] = {
            ...prov,
            apiKeys,
            hasApiKey: Boolean(store[pid]) || apiKeys.some((k) => k.hasApiKey),
          };
        }
        const authStatuses = bundle.authStatuses.map((status) => {
          const hasKey = Boolean(store[status.provider]);
          return hasKey
            ? { ...status, configured: true, source: "auth.json", masked_preview: "••••", auth_type: "api_key" }
            : { ...status, configured: false, source: "none", masked_preview: null, auth_type: "none" };
        });
        for (const pid of Object.keys(modelsConfig.providers)) {
          if (authStatuses.some((s) => s.provider === pid)) continue;
          const hasKey = Boolean(store[pid]);
          authStatuses.push({
            provider: pid,
            configured: hasKey,
            source: hasKey ? "auth.json" : "none",
            masked_preview: hasKey ? "••••" : null,
            auth_type: hasKey ? "api_key" : "none",
          });
        }
        return { ...bundle, modelsConfig, authStatuses };
      }
      return res;
    };
  });

  const readStore = () => page.evaluate(() => ({ ...(window as unknown as { __TEST_AUTH_STORE__: Record<string, string> }).__TEST_AUTH_STORE__ }));

  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  // 1. 创建只有一个密钥的提供商并添加一个模型
  await settings.getByRole("button", { name: "添加自定义提供商", exact: true }).click();
  const addDialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  await addDialog.getByRole("textbox", { name: "显示名称", exact: true }).fill("MultiKey GW");
  await addDialog.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://multikey.example/v1");
  await addDialog.getByLabel("API 密钥", { exact: true }).fill("sk-first-key");
  await addDialog.getByRole("button", { name: "添加模型", exact: true }).click();
  await addDialog.getByRole("textbox", { name: "模型 ID", exact: true }).fill("model-a");
  await addDialog.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(addDialog).toHaveCount(0);

  const providerId = await page.evaluate(async () => {
    const bundle = await (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<import("../../src/types/ipc").ConfigBundle> } }).__TAURI_INTERNALS__.invoke("config_get_state");
    return Object.entries(bundle.modelsConfig.providers).find(([, p]) => p.name === "MultiKey GW")![0];
  });
  expect(await readStore()).toEqual({ [providerId]: "sk-first-key" });

  const openEditor = async () => {
    const card = settings.locator("[data-provider-card]").filter({ hasText: "MultiKey GW" }).first();
    await card.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑提供商 MultiKey GW", exact: true });
    await expect(editor).toBeVisible();
    return editor;
  };

  // 2. 添加第二把密钥并绑定到模型上，默认密钥不能被覆盖
  let editor = await openEditor();
  await expect(editor.getByLabel("API 密钥 (auth.json)", { exact: true })).toHaveAttribute("placeholder", "••••••••••••••••");
  await editor.getByRole("button", { name: "+ 新增密钥" }).click();
  await editor.getByLabel("API 密钥 2", { exact: true }).fill("sk-second-key");
  const modelKeySelect = editor.getByRole("combobox", { name: "API 密钥", exact: true }).first();
  await pickOptionByName(page, modelKeySelect, "密钥 2");
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);

  const storeAfterAdd = await readStore();
  expect(storeAfterAdd[providerId]).toBe("sk-first-key");
  const namedEntries = Object.keys(storeAfterAdd).filter((k) => k.startsWith(`${providerId}::key:`));
  expect(namedEntries).toHaveLength(1);
  const secondKeyEntry = namedEntries[0];
  const secondKeyId = secondKeyEntry.slice(`${providerId}::key:`.length);
  expect(storeAfterAdd[secondKeyEntry]).toBe("sk-second-key");

  const boundApiKeyId = await page.evaluate(async () => {
    const bundle = await (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<import("../../src/types/ipc").ConfigBundle> } }).__TAURI_INTERNALS__.invoke("config_get_state");
    return Object.values(bundle.modelsConfig.providers).find((p) => p.name === "MultiKey GW")!.models[0].apiKeyId;
  });
  expect(boundApiKeyId).toBe(secondKeyId);

  // 3. 新增密钥后填了草稿又点删除，再保存配置：草稿不能残留写回
  editor = await openEditor();
  await editor.getByRole("button", { name: "+ 新增密钥" }).click();
  await editor.getByLabel("API 密钥 3", { exact: true }).fill("sk-discarded-draft");
  await editor.getByRole("textbox", { name: "密钥名称 3", exact: true }).locator("..").getByRole("button", { name: "删除", exact: true }).click();
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(await readStore()).toEqual({ [providerId]: "sk-first-key", [secondKeyEntry]: "sk-second-key" });

  // 4. 删除第二把密钥并保存：默认密钥仍在，模型的悬空 apiKeyId 被清理
  editor = await openEditor();
  await editor.getByRole("textbox", { name: "密钥名称 2", exact: true }).locator("..").getByRole("button", { name: "删除", exact: true }).click();
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);

  expect(await readStore()).toEqual({ [providerId]: "sk-first-key" });
  const finalModelKeyId = await page.evaluate(async () => {
    const bundle = await (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<import("../../src/types/ipc").ConfigBundle> } }).__TAURI_INTERNALS__.invoke("config_get_state");
    return Object.values(bundle.modelsConfig.providers).find((p) => p.name === "MultiKey GW")!.models[0].apiKeyId;
  });
  expect(finalModelKeyId).toBeUndefined();
});
