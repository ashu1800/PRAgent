import { expect, test } from "@playwright/test";

test("undo previews the exact files, requires confirmation and preserves the transcript", async ({ page }) => {
  await page.goto("/?scenario=session&rewind=ok");
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  const preview = receipt.getByRole("button", { name: "预览文件撤销" });
  await preview.click();
  const dialog = page.getByRole("alertdialog", { name: "撤销本轮文件改动？" });
  await expect(dialog).toContainText("恢复：src/lib/format.ts");
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("session_apply_file_rewind");

  await preview.click();
  await dialog.getByRole("button", { name: "撤销文件改动" }).click();
  await expect(receipt.getByRole("status")).toContainText("已撤销 1 个文件");
  await expect(page.getByText("修好了，测试全部通过。", { exact: true })).toBeVisible();
});

test("undo displays a stale file conflict without reporting success", async ({ page }) => {
  await page.goto("/?scenario=session&rewind=conflict");
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  await receipt.getByRole("button", { name: "预览文件撤销" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "撤销文件改动" }).click();
  await expect(receipt.getByRole("alert")).toContainText("File changed");
  await expect(receipt.getByRole("status")).toHaveCount(0);
});
