import { expect, test } from "@playwright/test";

 test("coding tools shows local dependency readiness and copies missing install commands", async ({ page }) => {
  await page.goto("/?scenario=session");
  const settingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await settingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();

  const codingTools = settings.getByRole("heading", { name: /^编程工具/ });
  const advanced = settings.getByRole("button", { name: /^高级编程设置/ });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByRole("switch", { name: "本机脚本调试" })).toHaveCount(0);
  await expect(settings.getByRole("region", { name: "本机依赖体检" })).toHaveCount(0);
  await advanced.click();
  await expect(codingTools).toContainText("基础编程");
  const health = settings.getByRole("region", { name: "本机依赖体检" });
  const depToggle = health.getByRole("button", { name: /本机依赖体检/ });
  await expect(depToggle).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("coding_tools_status"))).toBe(false);
  await depToggle.click();
  await expect(depToggle).toContainText("5 / 10 个依赖已就绪");
  await expect(health.getByText("rust-analyzer", { exact: true })).toBeVisible();
  await expect(health.getByText("已就绪", { exact: true }).first()).toBeVisible();

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const missingGopls = health.getByRole("listitem").filter({ hasText: "gopls" });
  await expect(missingGopls.getByText("未发现", { exact: true })).toBeVisible();
  await missingGopls.getByRole("button", { name: "复制gopls安装命令" }).click();
  await expect(missingGopls.getByRole("button")).toContainText("已复制");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("go install golang.org/x/tools/gopls@latest");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("coding_tools_status"))).toBe(true);
});

test("coding presets apply the daily coding defaults", async ({ page }) => {
  await page.goto("/?scenario=session");
  const settingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await settingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  const search = settings.getByPlaceholder(/搜索设置/);
  await search.fill("code_debug");
  await expect(settings.getByRole("switch", { name: "本机脚本调试" })).toBeVisible();
  await search.fill("gopls");
  await expect(settings.getByText("gopls", { exact: true })).toBeVisible();
  await search.clear();
  await expect(settings.getByRole("button", { name: /^高级编程设置/ })).toHaveAttribute("aria-expanded", "false");
  const presets = settings.getByRole("region", { name: "使用预设" });
  await presets.getByRole("button", { name: "日常编程", exact: true }).click();
  await expect(presets.getByRole("button", { name: "日常编程" })).toHaveAttribute("aria-pressed", "true");
  await expect(settings.getByRole("switch", { name: "编辑后检查错误", exact: true })).toBeChecked();
  await expect(settings.getByRole("switch", { name: "理解代码结构", exact: true })).toBeChecked();
  await settings.getByRole("button", { name: /^高级编程设置/ }).click();
  await expect(settings.getByRole("switch", { name: "代码结构声明索引", exact: true })).not.toBeChecked();
  await expect(settings.getByRole("switch", { name: "代码重构工具", exact: true })).not.toBeChecked();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("config_save_settings")))
    .toBe(true);
});
