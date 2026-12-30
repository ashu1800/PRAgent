import { expect, test, type Page } from "@playwright/test";

async function seedGitDiff(page: Page, unstagedPaths: string[], stagedPaths: string[] = []) {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async ({ unstaged, staged }) => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    const mkFile = (path: string) => ({
      path, status: "M", addedLines: 1, removedLines: 0,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [
        { kind: "context", content: "const a = 1;", oldLine: 1, newLine: 1 },
        { kind: "add", content: "const b = 2;", oldLine: null, newLine: 2 },
      ] }],
    });
    const u = unstaged.map(mkFile);
    const s = staged.map(mkFile);
    const cwd = useWorkspaceStore.getState().cwd || "E:/ws";
    const diffPayload = { isGitRepo: true, branch: "main", headSha: "h1", files: [...u, ...s], staged: s, unstaged: u, commitSnapshot: "snap1" };
    const { api } = await import("/src/lib/tauri.ts");
    (api as unknown as Record<string, unknown>).workspaceGitStatusAndDiff = async () => diffPayload;
    useWorkspaceStore.setState({
      cwd,
      gitDiffCwd: cwd,
      gitDiff: diffPayload,
      loadingGitDiff: false,
      gitDiffError: null,
    });
    useAppStore.getState().setActiveMainView("changes");
    await useWorkspaceStore.getState().refreshGitDiff();
  }, { unstaged: unstagedPaths, staged: stagedPaths });
  await expect(page.locator("#main-view-changes")).toBeVisible();
  await expect(page.locator("#changes-tab-unstaged")).toBeVisible();
}

test("shows an error alert with retry when refreshing an already loaded git diff fails", async ({ page }) => {
  await seedGitDiff(page, ["src/a.ts"]);
  const panel = page.locator("#main-view-changes");
  await expect(panel.locator('[data-testid="changes-diff-pane"]')).toBeVisible();
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const { api } = await import("/src/lib/tauri.ts");
    const apiRef = api as unknown as Record<string, unknown>;
    (window as unknown as { __restoreDiff: () => void }).__restoreDiff = () => {
      apiRef.workspaceGitStatusAndDiff = orig;
    };
    var orig = apiRef.workspaceGitStatusAndDiff;
    apiRef.workspaceGitStatusAndDiff = async () => { throw new Error("刷新仓库状态失败"); };
    await useWorkspaceStore.getState().refreshGitDiff();
  });
  const errorBanner = panel.locator('[role="alert"]').filter({ hasText: "刷新仓库状态失败" });
  await expect(errorBanner).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __restoreDiff: () => void }).__restoreDiff();
  });
  await errorBanner.getByRole("button", { name: /重试|Retry/ }).click();
  await expect(panel.locator('[data-tone="error"]')).toHaveCount(0);
});

test("commit prompt keeps background controls enabled and cancel does not trigger a git refresh", async ({ page }) => {
  await seedGitDiff(page, [], ["src/staged.ts"]);
  const panel = page.locator("#main-view-changes");
  await panel.locator("#changes-tab-staged").click();
  await expect(panel.locator("button.pragent-commit")).toBeVisible();

  await panel.locator("button.pragent-commit").click();
  const dialog = page.locator('[role="dialog"], [role="alertdialog"]').filter({ has: page.locator("input, textarea") });
  await expect(dialog).toBeVisible();

  // Other tab button in background must NOT be disabled while the prompt is open
  await expect(panel.locator("#changes-tab-unstaged")).not.toBeDisabled();
  const callsBeforeCancel = await page.evaluate(() => {
    const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
    return mock.calls.filter((c) => c === "workspace_git_status_and_diff").length;
  });
  await page.getByRole("button", { name: /取消|Cancel/, exact: true }).last().click();
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(300);
  const callsAfterCancel = await page.evaluate(() => {
    const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
    return mock.calls.filter((c) => c === "workspace_git_status_and_diff").length;
  });
  expect(callsAfterCancel).toBe(callsBeforeCancel);
});

test("selectedChangeFile jumps to exact unique match and never arbitrary suffix collision", async ({ page }) => {
  await seedGitDiff(page, ["packages/a/src/index.ts", "packages/b/src/index.ts"]);
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    useWorkspaceStore.getState().setSelectedChangeFile("packages/b/src/index.ts");
  });
  await expect(page.locator('[data-testid="changes-diff-pane"]')).toHaveAttribute("aria-label", "packages/b/src/index.ts");

  // Ambiguous suffix match "src/index.ts" must not jump from b to arbitrary first match a
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    useWorkspaceStore.getState().setSelectedChangeFile("src/index.ts");
  });
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="changes-diff-pane"]')).toHaveAttribute("aria-label", "packages/b/src/index.ts");
});
