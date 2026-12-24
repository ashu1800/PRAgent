import { expect, test } from "@playwright/test";

test("web search settings show source health and allow pinning and disabling sources", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();
  await dialog.getByRole("button", { name: /展开联网搜索设置|Expand web search settings/i }).click();
  await expect(dialog.getByText("搜索来源健康度")).toBeVisible();

  const row = dialog.locator('[data-health-engine="mwmbl"]');
  await expect(row).toContainText("健康");
  await expect(row).toContainText("9 次 · 成功率 89% · 平均 3200ms");

  await row.getByRole("button", { name: "禁用" }).click();
  await expect(row.getByRole("button", { name: "启用" })).toBeVisible();
  await row.getByRole("button", { name: "启用" }).click();
  await expect(row.getByRole("button", { name: "禁用" })).toBeVisible();

  await row.getByRole("button", { name: "置顶" }).click();
  await expect(row).toContainText("优先 #1");
  await row.getByRole("button", { name: "取消置顶" }).click();
  await expect(row).not.toContainText("优先 #1");

  const csdn = dialog.locator('[data-health-engine="csdn"]');
  await expect(csdn).toContainText("波动");
  await expect(csdn).toContainText("HTTP 202 verification challenge");
});
