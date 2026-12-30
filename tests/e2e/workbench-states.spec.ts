import { expect, test } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

test("工作台空工作区与差异错误提供统一状态语义和重试", async ({ page }) => {
  await page.goto("/?scenario=session");
  await openMainView(page, "变更");
  const panel = page.locator("#main-view-changes");

  const cwd = await page.evaluate(async () => {
    const path = "/src/stores/useWorkspaceStore.ts";
    const { useWorkspaceStore } = await import(path);
    const currentCwd = useWorkspaceStore.getState().cwd;
    useWorkspaceStore.setState({ cwd: "", gitDiff: null, gitDiffError: null, loadingGitDiff: false });
    return currentCwd;
  });
  await expect(panel.getByRole("status")).toHaveText("打开工作区目录以查看变更。");

  const callsBeforeRetry = await page.evaluate(() => {
    const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
    return mock.calls.filter((call) => call === "workspace_git_status_and_diff").length;
  });
  await page.evaluate(async ({ cwd: workspaceCwd }) => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const { api } = await import("/src/lib/tauri.ts");
    (window as unknown as { __restoreGitStatus: () => void }).__restoreGitStatus = () => {
      api.workspaceGitStatusAndDiff = originalWorkspaceGitStatus;
    };
    var originalWorkspaceGitStatus = api.workspaceGitStatusAndDiff;
    api.workspaceGitStatusAndDiff = async () => { throw new Error("模拟差异读取失败"); };
    useWorkspaceStore.setState({ cwd: workspaceCwd, gitDiff: null, gitDiffError: null, loadingGitDiff: false });
    await useWorkspaceStore.getState().refreshGitDiff();
  }, { cwd });

  const error = panel.getByRole("alert");
  await expect(error).toHaveAttribute("data-tone", "error");
  await expect(error).toContainText("模拟差异读取失败");
  await page.evaluate(() => {
    (window as unknown as { __restoreGitStatus: () => void }).__restoreGitStatus();
  });
  await error.getByRole("button", { name: "重试" }).click();
  await expect(error).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
    return mock.calls.filter((call) => call === "workspace_git_status_and_diff").length;
  })).toBeGreaterThan(callsBeforeRetry);
});
