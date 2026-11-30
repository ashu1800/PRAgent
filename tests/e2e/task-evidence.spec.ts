import { expect, test } from "@playwright/test";

test("Timeline task opens its historical diff, passing test and recorded output", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  await page.getByRole("button", { name: /核对格式化测试/ }).click();
  const receipt = page.locator("article").getByRole("region", { name: "任务收据" });
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("task_get_evidence");
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await receipt.getByRole("button", { name: /src\/lib\/format\.ts/ }).click();
  await expect(receipt.getByText("return formattedDuration;")).toBeVisible();
  await receipt.getByRole("button", { name: /pnpm test.*测试通过.*退出码 0/ }).click();
  await expect(receipt.getByText("format suite: 12 passed")).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_bash");
});

test("Team distinguishes a failed test from a missing result or legacy receipt", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const failed = page.getByRole("region", { name: "任务收据" }).nth(0);
  const legacy = page.getByRole("region", { name: "任务收据" }).nth(1);
  await failed.getByRole("button", { name: "任务收据" }).click();
  await expect(failed.getByText("完成代理：build-worker")).toBeVisible();
  await failed.getByRole("button", { name: /src\/build\.rs/ }).click();
  await expect(failed.getByText("fn verify_build() {}")).toBeVisible();
  await failed.getByRole("button", { name: /cargo test.*测试失败.*退出码 101/ }).click();
  await expect(failed.getByText("1 failed")).toBeVisible();
  await failed.getByRole("button", { name: /go test.*未记录最终结果/ }).click();
  await expect(failed.getByText("background job started")).toBeVisible();
  await legacy.getByRole("button", { name: "任务收据" }).click();
  await expect(legacy.getByText("未记录可识别的测试运行。")).toBeVisible();
  await expect(page.getByText("测试通过", { exact: true })).toHaveCount(0);
});

test("a task receipt response does not leak into another session", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=slow");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const receipt = page.getByRole("region", { name: "任务收据" }).first();
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await expect(receipt.getByRole("status")).toHaveText("正在读取任务收据…");
  await page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ }).click();
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await expect(receipt.getByText("当前分支没有可关联的任务更新记录。")).toBeVisible();
  await expect(receipt.getByText("完成代理：build-worker")).toHaveCount(0);
});
