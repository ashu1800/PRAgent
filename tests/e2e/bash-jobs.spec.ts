import { expect, test } from "@playwright/test";

test("task panel shows owned jobs, refreshes logs and stops only the selected job", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const jobs = page.getByRole("region", { name: "Shell 后台作业" });
  await expect(jobs.getByText("退出码 7")).toBeVisible();
  const running = jobs.getByRole("button", { name: /pnpm test --watch.*build-worker/ });
  await running.click();
  const output = jobs.getByLabel("作业输出");
  await expect(output).toContainText("watcher ready");
  await expect(output).toContainText("watcher still running");
  await expect(jobs.getByText("mock-background-run")).toBeVisible();
  await expect(jobs.getByText("工作目录")).toBeVisible();

  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(jobs.getByText("本会话在当前应用进程中没有后台作业。")).toBeVisible();
  await expect(running).toHaveCount(0);
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).click();
  await running.click();

  const stop = jobs.getByRole("button", { name: "停止作业", exact: true });
  await stop.click();
  const dialog = page.getByRole("alertdialog", { name: "停止后台作业？" });
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(stop).toBeEnabled();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("jobs_stop");
  await stop.click();
  await dialog.getByRole("button", { name: "停止作业" }).click();
  await expect(jobs.getByText("已停止", { exact: true })).toBeVisible();
  await expect(output).toContainText("watcher stopped");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_abort");
  await jobs.getByRole("button", { name: /pnpm build/ }).click();
  await expect(output).toContainText("build failed");
  await expect(jobs.getByText("仅显示最近的 32 KiB 输出。")).toBeVisible();
});

test("shows an expired-job receipt without output or stop controls", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=receipts");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const receipts = page.getByRole("region", { name: "已保存的结束回执" });
  await expect(receipts).toContainText("退出码 9");
  await expect(receipts).toContainText("previous-run-id");
  await expect(receipts.getByRole("button")).toHaveCount(0);
  await expect(receipts.getByLabel("作业输出")).toHaveCount(0);
});

test("hides background job completion notices from chat body while keeping subagent results visible", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=wake");
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
  await expect(page.getByText(/后台任务.*完成/)).toHaveCount(0);

  await page.getByRole("button", { name: /已完成/ }).last().click();
  await expect(page.getByText(/子智能体「worker」已结束/)).toBeVisible();
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
});
