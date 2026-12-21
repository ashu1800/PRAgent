import { expect, test } from "@playwright/test";
import { pickOption } from "./select-helpers";

test("智能上下文设置分别保存，在关闭后仍可确认或取消清理", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "Agent", exact: true }).click();
  const enabled = settings.getByRole("switch", { name: "智能上下文管理" });
  await expect(enabled).toBeChecked();
  const panel = settings.locator("section").filter({ has: page.getByRole("switch", { name: "智能上下文管理" }) }).last();
  await panel.getByRole("button", { name: "展开详情" }).click();
  const mode = panel.getByRole("combobox", { name: "模式", exact: true });
  await expect(mode).toHaveAttribute("data-value", "auto");
  const read = panel.getByRole("switch", { name: /文件读取/ });
  await expect(read).not.toBeChecked();
  await expect(panel.getByRole("switch", { name: "内容搜索" })).toBeChecked();
  await pickOption(page, mode, "economy");
  await expect(mode).toHaveAttribute("data-value", "economy");
  await read.check();
  await expect(read).toBeChecked();
  const cache = panel.getByRole("spinbutton", { name: "缓存容量上限" });
  const days = panel.getByRole("spinbutton", { name: "保留天数" });
  await expect(cache).toHaveValue("500");
  await expect(days).toHaveValue("7");
  await cache.fill("8");
  await cache.blur();
  await expect(cache).toHaveValue("16");
  await days.fill("15");
  await days.blur();
  await enabled.uncheck();
  await expect(mode).toHaveAttribute("data-value", "off");

  const clears = () => page.evaluate(() => window.__PRAGENT_MOCK__!.calls.filter((cmd) => cmd === "smart_context_clear").length);
  const clear = panel.getByRole("button", { name: "清理缓存", exact: true });
  const confirm = page.getByRole("alertdialog", { name: "清理智能上下文缓存" });
  await clear.click();
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(confirm).toBeHidden();
  expect(await clears()).toBe(0);
  await clear.click();
  await confirm.getByRole("button", { name: "清理缓存" }).click();
  await expect.poll(clears).toBe(1);
  await expect(page.getByText("已清理 5 条缓存结果", { exact: true })).toBeVisible();
  await enabled.check();
  await expect(mode).toHaveAttribute("data-value", "economy");
  const saved = await page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).globalSettings.smartContext;
  });
  expect(saved).toMatchObject({ mode: "economy", read: true, maxCacheMb: 16, retentionDays: 15 });
});

test("工具卡片保留原文，回查只追加到草稿，统计按预览字节计算", async ({ page }) => {
  await page.goto("/?scenario=empty");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试智能上下文");
  await composer.press("Enter");
  await expect(page.getByText("已找到代理相关定义。", { exact: true })).toBeVisible();
  await page.locator("[data-composer-metrics] button.pragent-metrics-trigger").hover();
  const stats = page.getByRole("tooltip");
  await expect(stats).toContainText("智能上下文（本分支）");
  await expect(stats).toContainText("17 KiB");
  await composer.fill("保留草稿");
  await page.getByRole("button", { name: /^已完成/, expanded: false }).click();
  await page.getByRole("button", { name: "已运行命令", exact: true }).click();
  const output = page.locator(".pragent-tool-io");
  await expect(output).toContainText("src/proxy.ts:1:proxyPool");
  await expect(output).toContainText("模型预览 21 KiB → 4.0 KiB");
  await output.getByRole("button", { name: "让模型回查" }).click();
  await expect(composer).toContainText("保留草稿");
  await expect(composer).toContainText("context_search 回查结果 r_mock_log");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
});
