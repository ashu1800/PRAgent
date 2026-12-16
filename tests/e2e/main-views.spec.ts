import { expect, test } from "@playwright/test";
import { openMainView as openView } from "./main-view-helpers";

test("the main view switcher has eight views and preserves the chat draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("切换视图后保留的草稿");
  const switcher = page.getByRole("button", { name: "切换主视图: 对话" });
  await expect(switcher).toBeVisible();
  await expect(switcher).toHaveCSS("app-region", "no-drag");
  await switcher.click();
  const options = page.getByRole("listbox", { name: "切换主视图" });
  await expect(switcher).toHaveAttribute("aria-controls", "main-view-options");
  await expect(options).toHaveId("main-view-options");
  await expect(options).toHaveCSS("app-region", "no-drag");
  await expect(options.getByRole("option")).toHaveCount(8);
  await expect(options.getByRole("option", { name: "破限", exact: true })).toHaveCount(0);

  const views = [
    ["文件", "files"],
    ["变更", "changes"],
    ["终端", "terminal"],
    ["计划", "plan"],
    ["任务", "tasks"],
    ["上下文", "context"],
    ["插件", "plugins"],
  ] as const;
  for (const [label, id] of views) {
    if (id === "files") {
      await options.getByRole("option", { name: label, exact: true }).click();
    } else {
      await openView(page, label);
    }
    await expect(page.locator(`#main-view-${id}`)).toBeVisible();
    await expect(composer).toBeHidden();
  }
  await openView(page, "对话");
  await expect(composer).toBeVisible();
  await expect.poll(() => composer.evaluate((element) => element.textContent)).toBe("切换视图后保留的草稿");
  await expect(page.locator(".pragent-wb-tab, [id^='wb-panel-']")).toHaveCount(0);
});

test("the main view switcher opens on hover and closes when the pointer leaves", async ({ page }) => {
  await page.goto("/?scenario=session");
  const switcher = page.getByRole("button", { name: "切换主视图: 对话" });
  const options = page.getByRole("listbox", { name: "切换主视图" });
  await expect(options).toBeHidden();
  await switcher.hover();
  await expect(options).toBeVisible();
  await options.getByRole("option", { name: "文件", exact: true }).hover();
  await expect(options).toBeVisible();
  await page.mouse.move(10, 600);
  await expect(options).toBeHidden();
});

test("the main view switcher is keyboard navigable and recent tools stay session-scoped", async ({ page }) => {
  await page.goto("/?scenario=session");
  const switcher = page.getByRole("button", { name: "切换主视图: 对话" });
  await switcher.focus();
  await page.keyboard.press("ArrowDown");
  const options = page.getByRole("listbox", { name: "切换主视图" });
  await expect(options).toBeVisible();
  await page.keyboard.press("ArrowUp");
  await expect(options).toHaveAttribute("aria-activedescendant", "main-option-plugins");
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-view-plugins")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-plugins")).toBeVisible();

  await openView(page, "变更");
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  const sidebar = page.locator("aside").first();
  const otherSession = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await otherSession.click();
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-files")).toBeVisible();
});

test("files and changes prioritize content at the minimum window size", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 580 });
  await page.goto("/?scenario=session&git=review&jobs=sample&subagents=running");
  const activities = page.getByRole("group", { name: "后台活动" });
  await expect(activities.getByRole("button")).toHaveCount(4);
  const process = activities.getByRole("button", { name: /pnpm test --watch/ });
  await process.click();
  const details = page.getByRole("dialog", { name: /pnpm test --watch/ });
  await expect(details).toBeVisible();
  expect((await details.boundingBox())!.x).toBeGreaterThanOrEqual((await page.locator("#main-view-chat").boundingBox())!.x);
  await openView(page, "文件");
  await expect(activities).toBeHidden();
  await expect(details).toBeHidden();
  const spacer = page.locator("[data-titlebar-spacer]");
  expect(await spacer.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(32);
  const files = page.locator("#main-view-files");
  await files.getByRole("textbox", { name: "过滤文件名..." }).fill("format.ts");
  await files.getByRole("button", { name: "format.ts", exact: true }).click();

  const tree = page.getByTestId("files-tree-pane");
  const preview = page.getByTestId("files-preview-pane");
  await expect(tree).toBeHidden();
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "目录" }).click();
  await expect(tree).toBeVisible();
  await preview.getByRole("button", { name: "目录" }).click();
  await expect(tree).toBeHidden();

  await openView(page, "变更");
  const changes = page.locator("#main-view-changes");
  const changesList = page.getByTestId("changes-file-list");
  const diff = page.getByTestId("changes-diff-pane");
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();
  await changes.getByRole("button", { name: "文件列表" }).click();
  await expect(changesList).toBeVisible();
  await changesList.getByRole("button", { name: /format\.ts/ }).click();
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();
});
