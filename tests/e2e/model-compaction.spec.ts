import { expect, test } from "@playwright/test";
import { pickOptionByName } from "./select-helpers";

test("model editor hides compaction retention and keeps pricing behind a switch", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();

  const pricingSwitch = editor.getByRole("switch", { name: "显示单价" });
  await expect(editor.getByText("压缩时保留的近期 token 数", { exact: true })).toHaveCount(0);
  await expect(pricingSwitch).not.toBeChecked();
  await expect(editor.getByRole("spinbutton", { name: "输入", exact: true })).toHaveCount(0);

  await pricingSwitch.check();
  const inputPrice = editor.getByRole("spinbutton", { name: "输入", exact: true });
  await expect(inputPrice).toHaveValue("3");
  await expect(editor.getByRole("spinbutton", { name: "输出", exact: true })).toHaveValue("15");
  await expect(editor.getByRole("spinbutton", { name: "缓存读取", exact: true })).toHaveValue("0.3");
  await expect(editor.getByRole("spinbutton", { name: "缓存写入", exact: true })).toHaveValue("3.75");
  await inputPrice.fill("4.5");
  await pricingSwitch.uncheck();
  await expect(editor.getByRole("spinbutton")).toHaveCount(0);
  await pricingSwitch.check();
  await expect(inputPrice).toHaveValue("4.5");
  await pricingSwitch.uncheck();

  const save = editor.getByRole("button", { name: "保存配置", exact: true });
  await save.click();
  await expect(editor).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((call) => call === "config_save_models").length ?? 0)).toBe(1);
  const savedModel = await page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).modelsConfig.providers.mock.models[0];
  });
  expect(savedModel.compactionKeepRecentTokens).toBe(6400);
  expect(savedModel.cost).toEqual({ input: 4.5, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
});

test("dedicated compaction model can be set and reset without changing other settings", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: "上下文压缩", exact: true }).click();

  const savedSettings = () => page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).globalSettings;
  });
  const model = settings.getByRole("combobox", { name: "压缩模型", exact: true });
  const threshold = settings.getByRole("spinbutton", { name: "自动压缩阈值", exact: true });
  await expect(model).toHaveAttribute("data-value", "");
  await threshold.fill("81");
  await threshold.blur();
  await expect.poll(async () => (await savedSettings()).compaction?.thresholdPercent).toBe(81);

  const before = await savedSettings();
  const route = { modelProvider: "mock", modelId: "mock-sonnet" };
  await pickOptionByName(page, model, "Mock / Mock Sonnet");
  await expect.poll(savedSettings).toEqual({
    ...before,
    compaction: { ...before.compaction, ...route },
  });
  await expect(model).toHaveAttribute("data-value", JSON.stringify([route.modelProvider, route.modelId]));

  await pickOptionByName(page, model, "沿用当前对话模型");
  await expect.poll(savedSettings).toEqual(before);
  await expect(model).toHaveAttribute("data-value", "");
});
