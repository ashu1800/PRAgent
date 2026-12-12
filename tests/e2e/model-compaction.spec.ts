import { expect, test } from "@playwright/test";
import { pickOptionByName } from "./select-helpers";

test("model compaction retention rejects invalid drafts and saves or clears the override", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  const modelToggle = () => editor.getByRole("button", { name: "Mock Sonnet", exact: true }).first();
  const expandModel = async () => {
    const toggle = modelToggle();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  };
  await expandModel();

  const budget = editor.getByRole("textbox", { name: "压缩时保留的近期 token 数" });
  const save = editor.getByRole("button", { name: "保存更改", exact: true });
  const calls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((call) => call === "config_save_models") ?? []);
  const savedBudget = () => page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).modelsConfig.providers.mock.models[0].compactionKeepRecentTokens;
  });

  await expect(budget).toHaveAttribute("placeholder", "沿用当前压缩设置");
  for (const invalid of ["0", "-1", "1.5", "4294967296"]) {
    await budget.fill(invalid);
    await expect(budget).toHaveAttribute("aria-invalid", "true");
    await expect(save).toBeDisabled();
  }
  expect(await calls()).toHaveLength(0);

  await budget.fill("6400");
  await expect(budget).toHaveAttribute("aria-invalid", "false");
  await save.click();
  await expect.poll(calls).toHaveLength(1);
  await expect.poll(savedBudget).toBe(6400);
  await expandModel();
  await expect(budget).toHaveValue("6400");

  await budget.fill("");
  await save.click();
  await expect.poll(calls).toHaveLength(2);
  await expect.poll(savedBudget).toBeUndefined();
  await expandModel();
  await expect(budget).toHaveValue("");
  await expect(budget).toHaveAttribute("placeholder", "沿用当前压缩设置");
});

test("dedicated compaction model can be set and reset without changing other settings", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "Agent", exact: true }).click();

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
