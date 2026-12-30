import { openMainView } from "./main-view-helpers";

import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function openReview(page: Page, scenario: string) {
  await page.goto(`/?scenario=session&pr=${scenario}`);
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await openMainView(page, "变更");
  await page.getByRole("button", { name: "PR 检查", exact: true }).click();
  return page.getByRole("region", { name: "PR 检查" });
}

test("PR queries are opt-in and describe the remote commit instead of the local diff", async ({ page }) => {
  const review = await openReview(page, "ambiguous");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("workspace_pull_request");
  await review.getByRole("button", { name: "查询 PR" }).click();
  await expect(review.getByRole("status")).toContainText("无法在 demo/agent 唯一确定");
  await review.getByRole("button", { name: "#8", exact: true }).click();
  await expect(review.getByText("demo/agent #8")).toBeVisible();
  await expect(review.getByText("本地 HEAD（222222222222）与 PR 头提交不同。", { exact: false })).toBeVisible();
  await expect(review.getByText("Rust tests").locator(".." )).toContainText("失败");
  await expect(review.getByText("Frontend build").locator("..")).toContainText("通过");
  await expect(review.getByText("Integration").locator("..")).toContainText("等待或运行中");
  await expect(review.getByText("PR 改动文件（42）")).toBeVisible();
  await expect(review.getByRole("button", { name: "在 GitHub 查看完整 Diff" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /未暂存/ })).toHaveCount(0);
  await review.getByLabel("PR 编号（可选）").fill("9");
  await review.getByRole("button", { name: "查询 PR" }).click();
  await expect(review.getByText("未报告", { exact: true })).toBeVisible();
  await expect(review.getByText("通过", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "PR 检查", exact: true }).click();
  await expect(page.getByRole("tab", { name: /未暂存/ })).toBeVisible();
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((name) => /^workspace_git_(stage|unstage|commit)/.test(name))).toEqual([]);
});

test("PR lookup explains missing GitHub CLI and rejects invalid numbers before IPC", async ({ page }) => {
  const review = await openReview(page, "missing");
  await review.getByLabel("PR 编号（可选）").fill("8invalid");
  await review.getByRole("button", { name: "查询 PR" }).click();
  await expect(review.getByRole("alert")).toContainText("请输入有效的正整数 PR 编号");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("workspace_pull_request");
  await review.getByLabel("PR 编号（可选）").clear();
  await review.getByRole("button", { name: "查询 PR" }).click();
  await expect(review.getByRole("alert")).toContainText("找不到 GitHub CLI");
});

test("light theme CI passed badge meets WCAG AA contrast", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light&pr=ambiguous");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await openMainView(page, "变更");
  await page.getByRole("button", { name: "PR 检查", exact: true }).click();
  const review = page.getByRole("region", { name: "PR 检查" });
  await review.getByRole("button", { name: "查询 PR" }).click();
  await review.getByRole("button", { name: "#8", exact: true }).click();
  await expect(review.getByText("Frontend build").locator("..")).toContainText("通过");
  const axe = await new AxeBuilder({ page })
    .include("#main-view-changes")
    .withRules(["color-contrast"])
    .analyze();
  expect(axe.violations).toEqual([]);
});
