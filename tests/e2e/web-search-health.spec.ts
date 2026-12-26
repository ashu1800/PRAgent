import { expect, test } from "@playwright/test";

test("web search settings show source health and allow pinning and disabling sources", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();
  const connection = dialog.getByRole("button", { name: /连接设置|Connection settings/i });
  const keyDraft = dialog.getByPlaceholder(/输入 API Key|Enter API key/i);
  await expect(connection).toHaveAttribute("aria-expanded", "false");
  await expect(keyDraft).toBeHidden();

  const search = dialog.getByPlaceholder(/搜索设置|Search settings/i);
  await search.fill("密钥");
  await expect(connection).toHaveAttribute("aria-expanded", "true");
  await expect(keyDraft).toBeVisible();
  await search.fill("");
  await expect(connection).toHaveAttribute("aria-expanded", "false");
  await expect(keyDraft).toBeHidden();

  await connection.click();
  await expect(keyDraft).toBeVisible();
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
