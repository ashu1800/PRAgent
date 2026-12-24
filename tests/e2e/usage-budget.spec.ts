import { expect, test } from "@playwright/test";

test("configures usage budgets and flags warnings, exceeded, and unpriced usage", async ({ page }) => {
  await page.goto("/?e2e=1&usageUnpriced=1");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /^用量统计$/ }).click();

  await expect(dialog.getByRole("heading", { name: "用量预算" })).toBeVisible();
  await expect(dialog.getByText("尚未设置用量预算。")).toBeVisible();

  const dailyCost = dialog.getByLabel("每日花费上限（USD）");
  await dailyCost.fill("150");
  await dialog.getByRole("button", { name: "保存预算" }).click();
  await expect(dialog.getByText(/已用 .*81%/)).toBeVisible();
  await expect(dialog.getByText("接近上限 / 价格不完整").first()).toBeVisible();

  await dailyCost.fill("100");
  await dialog.getByRole("button", { name: "保存预算" }).click();
  await expect(dialog.getByText(/已用 .*122%/)).toBeVisible();
  await expect(dialog.getByText("已超限").first()).toBeVisible();

  // A generous cost limit still warns when unpriced tokens make the cost a lower bound.
  await dailyCost.fill("1000");
  await dialog.getByRole("button", { name: "保存预算" }).click();
  await expect(dialog.getByText(/另有 .* Token 未定价/)).toBeVisible();
  await expect(dialog.getByText(/部分用量来自未配置单价的模型/)).toBeVisible();
  await expect(dialog.getByText(/未定价模型：local\/unpriced-model/)).toBeVisible();

  await dailyCost.fill("");
  await dialog.getByRole("button", { name: "保存预算" }).click();
  await expect(dialog.getByText("尚未设置用量预算。")).toBeVisible();
});
