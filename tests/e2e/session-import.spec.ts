import { test, expect } from "@playwright/test";

test("imports a ZCode session from the sidebar import dialog", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/?e2e=1");
  await expect(page.getByTestId("sidebar-import-session")).toBeVisible();
  await page.getByTestId("sidebar-import-session").click();

  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("session-import-source-zcode")).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(page.getByText("ZCode 历史会话")).toBeVisible();

  await page.getByTestId("session-import-source-dsh").click();
  await expect(page.getByText("DeepSeek Harness 历史会话")).toBeVisible();
  await page.getByTestId("session-import-source-zcode").click();

  const folders = dialog.getByTestId("session-import-folders");
  await expect(folders).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toHaveCount(0);

  await folders.getByRole("button", { name: /other-project/ }).click();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toHaveCount(0);

  await folders.getByRole("button", { name: /全部文件夹/ }).click();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toBeVisible();

  const row = page.getByTestId("session-import-row-zcode-mock-1");
  await row.getByRole("checkbox").click();
  await expect(page.getByText("已选 1 个会话")).toBeVisible();
  await page.getByTestId("session-import-apply").click();
  await expect(dialog.getByText("已导入 1 个会话")).toBeVisible();
});
