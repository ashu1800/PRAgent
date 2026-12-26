import { expect, test } from "@playwright/test";

async function openSidebarMenu(page: any, name = "更多会话操作") {
  const row = page.locator("aside [data-session-row][data-active]:visible");
  await expect(row).toBeVisible({ timeout: 15_000 });
  const button = row.getByRole("button", { name, exact: true });
  // 会话行的操作列在行获得焦点/悬停前为 pointer-events: none；与既有用例一致用键盘向下打开。
  await button.press("ArrowDown");
  return page.getByRole("menu", { name });
}

test("import dialog offers a clear PRAgent .pragent entry with trust warning and keeps third-party sources", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/?e2e=1");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog).toBeVisible();

  const entry = dialog.getByTestId("session-import-pragent");
  await expect(entry).toBeVisible();
  await expect(entry).toContainText("PRAgent 会话文件");
  await expect(entry).toContainText("从 .pragent 单会话文件导入为新副本");
  await expect(entry).toContainText("选择本地工作目录");
  await expect(entry).toContainText("不会恢复执行授权或文件快照");
  await expect(entry).toContainText("仅导入可信来源");
  await expect(entry).toContainText("导出文件包含对话与工具结果等敏感信息");

  // 第三方来源入口保持不变。
  await expect(dialog.getByTestId("session-import-source-zcode")).toBeVisible();
  await expect(dialog.getByTestId("session-import-source-dsh")).toBeVisible();
  await expect(dialog.getByTestId("session-import-source-claude-code")).toBeVisible();
  await expect(dialog.getByTestId("session-import-source-codex")).toBeVisible();
  await expect(dialog.getByTestId("session-import-source-generic")).toBeVisible();
});

test("PRAgent import does not fake success when the native picker is cancelled", async ({ page }) => {
  await page.goto("/?e2e=1");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  const button = dialog.getByTestId("session-import-pragent-button");
  await button.click();

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__PRAGENT_MOCK__?.calls.filter((call) => call === "session_import_pragent").length ?? 0
      )
    )
    .toBe(1);
  await expect(dialog).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(page.getByText("已导入 PRAgent 会话")).toHaveCount(0);
  await expect(
    page.locator("aside [data-session-row]").filter({ hasText: "导入的 PRAgent 会话" })
  ).toHaveCount(0);
});

test("PRAgent import refreshes the session list and opens the imported copy", async ({ page }) => {
  await page.goto("/?e2e=1&pragentImport=ok");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  await dialog.getByTestId("session-import-pragent-button").click();

  await expect(dialog).toBeHidden();
  const row = page
    .locator("aside [data-session-row]")
    .filter({ hasText: "导入的 PRAgent 会话" })
    .first();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-active", "true");
  await expect(page.getByText("已导入 PRAgent 会话")).toBeVisible();

  const state = await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const current = useSessionStore.getState().current;
    return { sessionId: current?.sessionId, permissionMode: current?.permissionMode };
  });
  expect(state.sessionId).toBe("mock-import-1");
  // 导入为新副本：不继承原会话的完全执行授权。
  expect(state.permissionMode).not.toBe("full");

  const probe = await page.evaluate(() => ({
    id: window.__PRAGENT_MOCK__?.importPragentSessionId,
    calls: window.__PRAGENT_MOCK__?.calls ?? [],
  }));
  expect(probe.id).toBe("mock-import-1");
  expect(probe.calls.filter((call) => call === "session_import_pragent")).toHaveLength(1);
});

test("PRAgent import shows a readable error when the file is rejected", async ({ page }) => {
  await page.goto("/?e2e=1&pragentImport=fail");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  await dialog.getByTestId("session-import-pragent-button").click();

  const error = dialog.getByTestId("session-import-pragent-error");
  await expect(error).toBeVisible();
  await expect(error).toContainText("PRAgent 会话文件损坏或版本不兼容");
  await expect(dialog).toBeVisible();
});

test("sidebar exports the active session file and toasts only after a confirmed write", async ({
  page,
}) => {
  await page.goto("/?e2e=1&scenario=session&pragentExport=ok");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  const menu = await openSidebarMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveCount(3);
  const exportItem = menu.getByRole("menuitem", {
    name: "导出 PRAgent 会话文件",
    exact: true,
  });
  await expect(exportItem).toBeVisible();
  await exportItem.click();

  const toast = page.locator(".pragent-toast-card").filter({ hasText: "PRAgent 会话文件已导出" });
  await expect(toast).toBeVisible();
  await expect(menu).toHaveCount(0);
  const exported = await page.evaluate(
    () => window.__PRAGENT_MOCK__?.exportedPragentSessionIds ?? []
  );
  expect(exported).toEqual(["mock-session"]);
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((call) => call === "session_export_pragent")).toHaveLength(1);
});

test("sidebar export stays silent for ordinary mock users and when the backend reports cancel", async ({
  page,
}) => {
  await page.goto("/?e2e=1&scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  const menu = await openSidebarMenu(page);
  await menu
    .getByRole("menuitem", { name: "导出 PRAgent 会话文件", exact: true })
    .click();

  await expect
    .poll(() =>
      page.evaluate(
        () => window.__PRAGENT_MOCK__?.exportedPragentSessionIds?.length ?? 0
      )
    )
    .toBe(1);
  await expect(menu).toHaveCount(0);
  await expect(page.getByText("PRAgent 会话文件已导出")).toHaveCount(0);
  await expect(page.locator(".pragent-toast-card")).toHaveCount(0);
});

test("sidebar export surfaces backend write failures", async ({ page }) => {
  await page.goto("/?e2e=1&scenario=session&pragentExport=fail");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  const menu = await openSidebarMenu(page);
  await menu
    .getByRole("menuitem", { name: "导出 PRAgent 会话文件", exact: true })
    .click();

  const toast = page.locator(".pragent-toast-card").filter({ hasText: "无法写入 PRAgent 会话文件" });
  await expect(toast).toBeVisible();
});

test("PRAgent file entry and export menu are internationalized", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" }))
  );
  await page.goto("/?e2e=1&scenario=session");
  const menu = await openSidebarMenu(page, "More session actions");
  await expect(
    menu.getByRole("menuitem", { name: "Export PRAgent session file", exact: true })
  ).toBeVisible();

  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  const entry = dialog.getByTestId("session-import-pragent");
  await expect(entry).toBeVisible();
  await expect(entry).toContainText("PRAgent session file");
  await expect(entry).toContainText("Import a .pragent single-session file as a new copy");
  await expect(entry).toContainText("execution approvals and file snapshots are not restored");
  await expect(entry).toContainText("Only import .pragent files from trusted sources");
  await expect(entry).toContainText("conversations and tool results");
});
