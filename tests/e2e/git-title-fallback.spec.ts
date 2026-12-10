import { expect, test } from "@playwright/test";

test("a clean Git snapshot clears the titlebar line counts instead of replaying edit-tool stats", async ({
  page,
}) => {
  await page.goto("/?scenario=session&theme=dark&git=clean");
  const branchPill = page.getByRole("button", {
    name: /点击查看当前分支变更|View branch changes in workbench/i,
  });
  await expect(branchPill).toBeVisible();
  await expect(branchPill).toContainText("fix/format-duration");

  // The transcript still contains the edit tool result (+4/-2); a loaded, clean snapshot is
  // authoritative and must not fall back to those historical numbers.
  await expect(branchPill).not.toContainText("+4");
  await expect(branchPill).not.toContainText("-2");
});
