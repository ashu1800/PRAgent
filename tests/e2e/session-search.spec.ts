import { expect, test } from "@playwright/test";
import { pickOption, pickOptionByName } from "./select-helpers";

test("sidebar searches message text explicitly and jumps to a hidden historical turn", async ({ page }) => {
  await page.goto("/?scenario=long&theme=dark");
  const firstTurn = page.locator('[data-turn-id="lu0"]').first();
  await expect(page.locator('[data-turn-id="lu159"]').first()).toBeAttached();
  await expect(firstTurn).toHaveCount(0);

  const sidebar = page.getByRole("complementary").first();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("/resume");
  await composer.press("Control+Enter");
  const input = sidebar.getByRole("textbox", { name: "搜索工作区或会话..." });
  await expect(input).toBeFocused();
  await input.fill("长会话压力测试");
  await sidebar.getByRole("button", { name: /^长会话压力测试/ }).first().click();
  await expect(sidebar.locator('[aria-current="page"]')).toContainText("长会话压力测试");

  await input.fill("只导出了 `value0`");
  const results = sidebar.getByRole("region", { name: "搜索消息正文" });
  await expect(results).toHaveCount(0);
  await input.press("Enter");
  await results.getByRole("button", { name: /module-0\.ts 只导出了/ }).click();
  await expect(page.getByRole("button", { name: "长会话压力测试", exact: true })).toBeVisible();
  await expect(firstTurn).toBeAttached();
  await expect(firstTurn).toBeInViewport();
  await expect(page.locator('[data-turn-id="lu159"]').first()).not.toBeInViewport();

  await input.fill("not-a-present-message");
  await sidebar.getByRole("button", { name: "搜索消息正文" }).click();
  await expect(results.getByRole("status")).toContainText("未找到匹配的消息");
});

test("searches a short Chinese query in an old branch and switches only on confirmation", async ({ page }) => {
  await page.goto("/?scenario=session&searchBranch=1");
  const sidebar = page.getByRole("complementary").first();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("/resume");
  await composer.press("Control+Enter");
  const input = sidebar.getByRole("textbox", { name: "搜索工作区或会话..." });
  await input.fill("旧");
  await pickOptionByName(page, sidebar.getByRole("combobox", { name: "正文搜索项目" }), "E:/demo/pragent-sample");
  await pickOption(page, sidebar.getByRole("combobox", { name: "会话更新时间" }), "7");
  await pickOption(page, sidebar.getByRole("combobox", { name: "归档范围" }), "all");
  await input.press("Enter");
  const results = sidebar.getByRole("region", { name: "搜索消息正文" });
  await expect(results.getByRole("status")).toContainText("未找到匹配的消息");
  await sidebar.getByLabel("包含旧分支").check();
  await pickOption(page, sidebar.getByRole("combobox", { name: "归档范围" }), "archived");
  await input.press("Enter");
  await expect(results.getByRole("status")).toContainText("未找到匹配的消息");
  await pickOption(page, sidebar.getByRole("combobox", { name: "归档范围" }), "all");
  await input.press("Enter");
  const hit = results.getByRole("button", { name: /旧分支.*旧版路由记录/ });
  await hit.click();
  const dialog = page.getByRole("alertdialog", { name: "旧分支" });
  await expect(dialog).toContainText("不会新开会话、发送消息或撤销文件");
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("session_switch_branch");
  await hit.click();
  await dialog.getByRole("button", { name: "切换并定位" }).click();
  await expect(page.locator('[data-turn-id="old-search-user"]').first()).toBeInViewport();
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls);
  expect(calls).toContain("session_switch_branch");
  expect(calls).not.toContain("agent_prompt");
  expect(calls).not.toContain("session_fork");
});
