import { expect, test } from "@playwright/test";

test("project trust requires confirmation, can be revoked and does not follow worktrees", async ({ page }) => {
  await page.goto("/?scenario=session");
  const sidebar = page.locator("aside").first();
  const original = sidebar.getByRole("button", { name: "修复 formatDuration" });
  await expect(original).toHaveAttribute("aria-current", "page");
  const openSettings = () => sidebar.getByRole("button", { name: "软件设置", exact: true }).click();
  const trust = page.getByRole("region", { name: "项目信任" });
  const allow = trust.getByRole("button", { name: "信任此工作区" });
  const confirm = page.getByRole("alertdialog", { name: "信任这个工作区？" });

  await openSettings();
  await expect(trust.getByText("未信任 · 仅加载全局资源")).toBeVisible();
  await expect(trust).toContainText(/不改变 .*执行审批/);
  await allow.click();
  await confirm.getByRole("button", { name: "取消" }).click();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("config_set_project_trust");
  await allow.click();
  await confirm.getByRole("button", { name: "信任此工作区" }).click();
  await expect(trust.getByRole("button", { name: "撤销信任" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(trust).toHaveCount(0);

  const workspaceHeader = sidebar.getByRole("button", { name: "pragent-sample", exact: true });
  await workspaceHeader
    .locator("xpath=..")
    .getByRole("button", { name: "更多工作区操作" })
    .click();
  await page.getByRole("menuitem", { name: "新建独立会话" }).click();
  await page.getByRole("dialog", { name: "新建独立会话" }).getByRole("button", { name: "创建工作区" }).click();
  await expect(sidebar.getByRole("button", { name: /独立工作区 独立会话/ })).toHaveAttribute("aria-current", "page");
  await openSettings();
  await expect(trust).toContainText("worktrees/isolated-1");
  await expect(allow).toBeEnabled();
  await page.keyboard.press("Escape");
  await original.click();
  await openSettings();
  await trust.getByRole("button", { name: "撤销信任" }).click();
  await expect(allow).toBeEnabled();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "config_set_project_trust").length)).toBe(2);
});
