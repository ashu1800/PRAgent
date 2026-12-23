import { expect, test } from "@playwright/test";

test("MCP App previews are opt-in, on demand, and inert", async ({ page }) => {
  const externalRequests: string[] = [];
  await page.route("https://mcp-preview.invalid/**", (route) => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto("/?mcp=1");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await page.getByRole("button", { name: "扩展能力", exact: true }).click();
  await page.getByRole("button", { name: "MCP", exact: true }).click();
  const appPanel = page.getByText("MCP App 静态预览", { exact: true });
  const appsCheckbox = page.getByRole("checkbox", { name: "允许 MCP App 静态预览" });
  const preview = page.getByRole("region", { name: "MCP App 预览内容" });
  const previewCalls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "mcp_read_app_preview"));

  await expect(appPanel).toHaveCount(0);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(appsCheckbox).not.toBeChecked();
  await appsCheckbox.check();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await appPanel.click();
  expect(await previewCalls()).toHaveLength(0);
  await page.getByRole("button", { name: "预览 search_notes 的 MCP App" }).click();
  await expect(preview.getByRole("heading", { name: "Note dashboard" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("summary");
  await expect(preview.getByText("Link label")).toBeVisible();
  await expect(preview).not.toContainText("Foreign content");
  await expect(preview.locator("a, img, script, style, iframe, form, input, svg, [onclick], [style]")).toHaveCount(0);
  expect(await page.evaluate(() => "__mockAppRan" in window)).toBe(false);
  expect(externalRequests).toEqual([]);
  expect(await previewCalls()).toHaveLength(1);
  const unrelatedCalls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd.startsWith("agent_") || cmd === "mcp_read_resource"));
  expect(unrelatedCalls).toEqual([]);

  await preview.getByRole("button", { name: "关闭预览" }).click();
  await expect(preview).toHaveCount(0);
  await page.getByRole("button", { name: "预览 write_note 的 MCP App" }).click();
  await expect(preview).toContainText("此 App 没有可显示的静态内容。");
  expect(await page.evaluate(() => "__mockAppRan" in window)).toBe(false);

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(preview).toHaveCount(0);
  await appsCheckbox.uncheck();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(appPanel).toHaveCount(0);
  expect(await previewCalls()).toHaveLength(2);
});
