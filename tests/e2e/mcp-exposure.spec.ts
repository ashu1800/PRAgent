import { expect, test } from "@playwright/test";
import { pickOption, pickOptionByName } from "./select-helpers";

test("MCP tools can override or inherit the server exposure policy", async ({ page }) => {
  await page.goto("/?mcp=1");
  const openMcp = async () => {
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    await page.getByRole("button", { name: "扩展能力", exact: true }).click();
    await page.getByRole("button", { name: "MCP", exact: true }).click();
    await page.getByText("2 个工具", { exact: true }).click();
  };
  await openMcp();
  const search = page.getByRole("combobox", { name: "search_notes 的暴露方式" });
  const write = page.getByRole("combobox", { name: "write_note 的暴露方式" });
  await expect(search).toHaveAttribute("data-value", "default");
  await expect(search).toHaveText("继承默认（按需加载）");
  await pickOption(page, search, "direct");
  await pickOption(page, write, "hidden");
  await expect(search).toHaveAttribute("data-value", "direct");
  await expect(write).toHaveAttribute("data-value", "hidden");

  await page.keyboard.press("Escape");
  await openMcp();
  await expect(search).toHaveAttribute("data-value", "direct");
  await expect(write).toHaveAttribute("data-value", "hidden");
  await pickOption(page, search, "default");
  await expect(search).toHaveText("继承默认（按需加载）");

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const defaultExposure = page.getByRole("combobox", { name: /默认工具暴露方式/ });
  await expect(defaultExposure).toHaveAttribute("data-value", "deferred");
  await pickOption(page, defaultExposure, "direct");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(search).toHaveText("继承默认（始终提供）");
  await expect(write).toHaveAttribute("data-value", "hidden");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "mcp_set_tool_exposure").length)).toBe(3);
});
