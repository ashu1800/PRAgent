import { expect, test } from "@playwright/test";

test("saved provider settings offer model catalog fetching without probes", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await expect(editor.getByRole("button", { name: "获取可用模型" })).toBeEnabled();
  await expect(editor.getByRole("button", { name: "测试连接" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "测试生成" })).toHaveCount(0);
});

test("shows the metadata-only trace after a run completes", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => {
    localStorage.setItem(
      "pragent-mock-ui-prefs",
      JSON.stringify({ workbenchOpen: true, activeWorkbenchTab: "context" })
    );
  });
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await expect(page.getByRole("tab", { name: "上下文", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "破限", exact: true })).toHaveCount(0);
  const composer = page.locator("[data-composer-input]");
  await composer.fill("这段测试请求不属于运行轨迹");
  await composer.press("Enter");
  const trace = page.locator("section", { has: page.getByRole("heading", { name: "最近一次运行轨迹" }) });
  await expect(trace).toContainText("运行结束 · 完成");
  await expect(trace).toContainText("收到首次输出");
  await expect(trace).not.toContainText("这段测试请求不属于运行轨迹");
  await trace.getByRole("button", { name: "复制脱敏轨迹" }).click();
  await expect(trace.getByRole("status")).toHaveText("已复制");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const report = JSON.parse(copied);
  expect(report).toMatchObject({ schemaVersion: 1, protocol: "anthropic-messages", runId: expect.stringMatching(/^run-/) });
  expect(report.rows).toContainEqual(expect.objectContaining({ phase: "finish", status: "completed" }));
  expect(copied).not.toContain("这段测试请求不属于运行轨迹");
});
