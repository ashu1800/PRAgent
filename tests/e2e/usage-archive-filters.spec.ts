import { expect, test, type Page } from "@playwright/test";

async function openTool(page: Page, name: string) {
  await page.getByRole("button", { name: "应用工具", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  return page.getByRole("dialog", { name: "设置", exact: true });
}

test("用量刷新只清除已消失的系列，模型重新出现时不自动恢复旧筛选", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const dialog = await openTool(page, "用量统计");
  const legend = dialog.locator("button[aria-pressed]");
  const model = legend.filter({ hasText: /gpt-6\.2-sol/i });
  const clear = dialog.getByRole("button", { name: "清除筛选", exact: true });
  const refresh = dialog.getByRole("button", { name: /刷新/ });
  await model.click();
  await dialog.getByRole("button", { name: /按日/ }).click();
  await expect(model).toHaveAttribute("aria-pressed", "true");
  const nextReport = await page.evaluateHandle(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const load = api.systemGetUsageStats;
    return (mode: "fail" | "same" | "replace") => {
      api.systemGetUsageStats = async () => {
        if (mode === "fail") throw new Error("模拟用量刷新失败");
        const report = await load();
        if (mode === "same") return report;
        const rename = <T extends { modelKey: string }>(row: T) => row.modelKey === "gpt-6.2-sol"
          ? { ...row, modelKey: "replacement", modelId: "replacement", modelName: "Replacement" }
          : row;
        return { ...report, models: report.models.map(rename), modelDaily: report.modelDaily.map(rename) };
      };
    };
  });
  await nextReport.evaluate((set) => set("fail"));
  await refresh.click();
  await expect(dialog.getByRole("alert")).toContainText("模拟用量刷新失败");
  await expect(clear).toBeVisible();
  await nextReport.evaluate((set) => set("same"));
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(model).toHaveAttribute("aria-pressed", "true");
  await nextReport.evaluate((set) => set("replace"));
  await refresh.click();
  await expect(legend.filter({ hasText: /replacement/i })).toBeVisible();
  await expect(model).toHaveCount(0);
  await expect(clear).toHaveCount(0);
  await nextReport.evaluate((set) => set("same"));
  await refresh.click();
  await expect(model).toHaveAttribute("aria-pressed", "false");
  await expect(clear).toHaveCount(0);
  await model.click();
  await expect(clear).toBeVisible();
});

test("归档中的独立工作区可按所属项目检索，搜索期间禁止全部删除", async ({ page }) => {
  const ids = ["worktree-sample", "ordinary-sample"];
  await page.addInitScript((archivedSessionIds) => {
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ archivedSessionIds }));
  }, ids);
  await page.goto("/?scenario=session&theme=light");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async (ids) => {
    const { api } = await import("/src/lib/tauri.ts");
    const list = api.sessionList;
    api.sessionList = async (cwd, limit, selected) => {
      if (!selected?.includes(ids[0])) return list(cwd, limit, selected);
      const common = { updatedAt: "2026-12-30T10:00:00Z", previewText: "", entryCount: 1, hasUserMessage: true };
      return [
        { ...common, sessionId: ids[0], sessionPath: "mock/worktree.jsonl", name: "独立分支任务", cwd: "D:/trees/check-123", projectCwd: "C:/workspace/OrchidParent" },
        { ...common, sessionId: ids[1], sessionPath: "mock/ordinary.jsonl", name: "普通任务", cwd: "C:/workspace/Other" },
      ];
    };
  }, ids);
  const dialog = await openTool(page, "管理归档会话");
  const rows = dialog.getByRole("list", { name: "归档会话" }).getByRole("listitem");
  const search = dialog.getByRole("searchbox", { name: "搜索标题或工作区" });
  const removeAll = dialog.getByRole("button", { name: "全部删除" });
  await expect(rows).toHaveCount(2);
  for (const query of ["独立分支", "D:\\TREES\\check-123", "orchidparent", "C:\\WORKSPACE\\OrchidParent"]) {
    await search.fill(query);
    await expect(removeAll).toBeDisabled();
    await expect(rows, query).toHaveCount(1);
    await expect(rows).toContainText("独立分支任务");
  }
  await search.fill("no-such-project");
  await expect(rows).toHaveCount(0);
  await expect(removeAll).toBeDisabled();
  await search.press("Escape");
  await expect(rows).toHaveCount(2);
  await expect(removeAll).toBeEnabled();
});
