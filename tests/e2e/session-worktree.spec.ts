import { openMainView } from "./main-view-helpers";

import { expect, test, type Page } from "@playwright/test";

const projectRow = (page: Page) => page.locator("aside").first();

async function openCreation(page: Page) {
  const workspace = projectRow(page).getByRole("button", { name: "pragent-sample", exact: true });
  await workspace.locator("xpath=..").getByRole("button", { name: "更多工作区操作" }).click();
  await page.getByRole("menuitem", { name: "新建独立会话" }).click();
  const dialog = page.getByRole("dialog", { name: "新建独立会话" });
  await expect(dialog.getByRole("textbox")).toHaveValue("HEAD");
  return dialog;
}

test("isolated sessions stay under the project while file tree, changes and terminal switch cwd", async ({ page }) => {
  await page.goto("/?scenario=session");
  const original = projectRow(page).getByRole("button", { name: "修复 formatDuration" });
  await expect(original).toHaveAttribute("aria-current", "page");
  const dialog = await openCreation(page);
  await dialog.getByRole("textbox").fill("release-tag");
  await dialog.getByRole("button", { name: "创建工作区" }).click();

  const isolated = projectRow(page).getByRole("button", { name: /独立工作区 独立会话/ });
  await expect(isolated).toHaveAttribute("aria-current", "page");
  await expect(projectRow(page).getByRole("button", { name: "isolated-1", exact: true })).toHaveCount(0);
  await expect(page.getByText("pragent/isolated-1", { exact: true })).toBeVisible();

  await openMainView(page, "文件");
  await expect(page.getByText("isolated-only.txt", { exact: true })).toBeVisible();
  await openMainView(page, "变更");
  await expect(page.getByRole("button", { name: /isolated-only\.txt/ })).toBeVisible();
  await openMainView(page, "终端");
  await expect(page.locator(".xterm-rows")).toContainText("worktrees/isolated-1");

  await original.click();
  await expect(original).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await expect(page.locator(".xterm-rows")).not.toContainText("worktrees/isolated-1");
  await isolated.click();
  await expect(isolated).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await openMainView(page, "终端");
  await expect(page.locator(".xterm-rows")).toContainText("worktrees/isolated-1");
});

test("cancel and invalid revisions keep the original session; an unavailable worktree does not fall back", async ({ page }) => {
  await page.goto("/?scenario=session&git=missing-worktree");
  const original = projectRow(page).getByRole("button", { name: "修复 formatDuration" });
  await expect(original).toHaveAttribute("aria-current", "page");
  const dialog = await openCreation(page);
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("session_create");
  await openCreation(page);
  await dialog.getByRole("textbox").fill("missing-ref");
  await dialog.getByRole("button", { name: "创建工作区" }).click();
  const error = page.getByRole("alertdialog", { name: "无法创建独立工作区" });
  await expect(error).toContainText("does not resolve to a commit");
  await error.getByRole("button", { name: "确定" }).click();
  await expect(original).toHaveAttribute("aria-current", "page");

  const composer = page.locator("[data-composer-input]");
  await page.keyboard.press("Control+Shift+T");
  const tree = page.getByRole("dialog", { name: "会话分支树 (/tree)" });
  await tree.getByRole("button", { name: "派生到独立工作区" }).click();
  await page.getByRole("dialog", { name: "派生到独立工作区" }).getByRole("button", { name: "创建工作区" }).click();
  const forked = projectRow(page).getByRole("button", { name: /派生独立会话/ });
  await expect(forked).toHaveAttribute("aria-current", "page");
  await original.click();
  await forked.click();
  await expect(page.getByRole("alert").filter({ hasText: "独立工作区已移动" })).toBeVisible();
  await expect(composer).toHaveCount(0);
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
});
