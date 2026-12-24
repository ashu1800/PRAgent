import { expect, test } from "@playwright/test";

test("MCP resource previews require opt-in, paginate, and display inert text", async ({ page }) => {
  await page.goto("/?mcp=1");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await page.getByRole("button", { name: "扩展能力", exact: true }).click();
  await page.getByRole("button", { name: "MCP", exact: true }).click();
  await expect(page.getByText("只读资源", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("checkbox", { name: "允许读取只读资源" }).check();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("只读资源", { exact: true }).click();
  await page.getByRole("button", { name: "列出资源", exact: true }).click();
  await expect(page.getByText("First note", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(page.getByText("Second note", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "下一页" })).toBeDisabled();
  await page.getByRole("button", { name: "上一页" }).click();
  await expect(page.getByText("First note", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "列出资源模板" }).click();
  await page.getByRole("button", { name: "填入 URI 模板" }).click();
  const uri = page.getByRole("textbox", { name: "资源 URI" });
  const read = page.getByRole("button", { name: "读取资源", exact: true });
  await expect(uri).toHaveValue("notes://items/{id}");
  await expect(read).toBeDisabled();
  await uri.fill("notes://items/42");
  await read.click();
  const preview = page.getByRole("region", { name: "预览资源" });
  await expect(preview).toContainText("notes://items/42");
  await expect(preview).toContainText("<strong>Literal resource text</strong>");
  await expect(preview.locator("strong")).toHaveCount(0);
  await expect(preview).toContainText("已省略二进制内容。");
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((cmd) => cmd === "mcp_list_resources")).toHaveLength(4);
  expect(calls.filter((cmd) => cmd === "mcp_read_resource")).toHaveLength(1);
  expect(calls.some((cmd) => cmd.startsWith("agent_"))).toBe(false);

  await page.getByRole("button", { name: "重连", exact: true }).click();
  await page.getByText("只读资源", { exact: true }).click();
  await expect(preview).toHaveCount(0);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("checkbox", { name: "允许读取只读资源" }).uncheck();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("只读资源", { exact: true })).toHaveCount(0);
});

test("MCP prompts preview and resource subscriptions surface update notifications", async ({ page }) => {
  await page.goto("/?mcp=1");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await page.getByRole("button", { name: "扩展能力", exact: true }).click();
  await page.getByRole("button", { name: "MCP", exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("checkbox", { name: "允许读取只读资源" }).check();
  await page.getByRole("button", { name: "保存", exact: true }).click();

  await page.getByText("提示词模板", { exact: true }).click();
  await page.getByRole("button", { name: "列出提示词模板", exact: true }).click();
  await expect(page.getByText("Summarize", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "预览模板 Summarize" }).click();
  await page.getByRole("textbox", { name: "topic", exact: true }).fill("周报");
  await page.getByRole("button", { name: "获取并预览" }).click();
  await expect(page.getByText("Prompt summarize: 周报", { exact: true })).toBeVisible();

  await page.getByText("只读资源", { exact: true }).click();
  await page.getByRole("textbox", { name: "资源 URI" }).fill("notes://items/42");
  await page.getByRole("button", { name: "订阅更新", exact: true }).click();
  await expect(page.getByRole("region", { name: "资源订阅" })).toContainText("notes://items/42");
  await expect(page.getByText("资源已更新：notes://items/42", { exact: true })).toBeVisible({
    timeout: 8000,
  });
  await page.getByRole("region", { name: "资源订阅" }).getByRole("button", { name: "取消订阅" }).click();
  await expect(page.getByText("尚未订阅任何资源。", { exact: true })).toBeVisible();
});
