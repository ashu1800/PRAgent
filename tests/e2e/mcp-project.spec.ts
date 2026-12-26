import { expect, test } from "@playwright/test";

test("project MCP approval is independent and can be revoked", async ({ page }) => {
  await page.goto("/?scenario=session&mcp=1&projectMcp=1");
  const openSettings = () => page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const openMcp = async () => {
    await page.getByRole("button", { name: "扩展能力", exact: true }).click();
    await page.getByRole("button", { name: "MCP", exact: true }).click();
    await page.getByRole("button", { name: "当前项目", exact: true }).click();
  };
  const project = page.getByRole("region", { name: "项目 MCP 配置" });
  const approvalButton = project.getByRole("button", { name: "批准此版本" });
  const approvalDialog = page.getByRole("alertdialog", { name: "批准这份项目 MCP 配置？" });
  const calls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);

  await openSettings();
  await openMcp();
  await expect(project).toContainText("待审核 · 尚未授权");
  await expect(project).toContainText("project-notes");
  await expect(project).toContainText("https://notes.example.com/mcp");
  expect(await calls()).not.toContain("mcp_set_project_approval");
  await approvalButton.click();
  await approvalDialog.getByRole("button", { name: "取消" }).click();
  expect(await calls()).not.toContain("mcp_set_project_approval");
  await approvalButton.click();
  await approvalDialog.getByRole("button", { name: "批准此版本" }).click();
  await expect(project).toContainText("当前版本已授权 · 新运行可使用");
  await project.getByRole("button", { name: "撤销 MCP 授权" }).click();
  await expect(project).toContainText("待审核 · 尚未授权");
  expect((await calls()).filter((name) => name === "mcp_set_project_approval")).toHaveLength(2);
  expect((await calls()).some((name) => /mcp_(restart|list_resources|read_resource)/.test(name))).toBe(false);
});
