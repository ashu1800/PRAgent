import { expect, test } from "@playwright/test";

test("titlebar run status summarizes active sessions and stops background jobs", async ({ page }) => {
  await page.goto("/?scenario=session&trayRun=active");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const trigger = page.getByRole("button", { name: "运行状态" });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = page.getByRole("menu", { name: "运行状态" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await expect(menu).toContainText("1 个会话运行中 · 1 个后台任务");
  await expect(menu).toContainText("1 项待处理");
  await expect(menu).toContainText("pnpm test");
  await menu.getByRole("menuitem", { name: "停止" }).click();
  await expect(menu).not.toContainText("pnpm test");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls?.includes("jobs_stop") ?? false)).toBe(true);
});

test("tray menu shows active run summary and opens the running session", async ({ page }) => {
  await page.setViewportSize({ width: 216, height: 280 });
  await page.goto("/?view=tray-menu&theme=light&trayRun=active");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.evaluate(async () => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }).__TAURI_INTERNALS__;
    const payload = await ipc.invoke("tray_get_state");
    await ipc.invoke("__mock_emit_event", { event: "tray-menu://opened", payload });
    const status = await ipc.invoke("tray_run_status");
    await ipc.invoke("__mock_emit_event", { event: "tray-menu://run-status", payload: status });
  });
  const status = page.locator('[data-tray-status="true"]');
  await expect(status).toContainText("1 个会话运行中 · 1 个后台任务");
  await expect(status).toContainText("1 项待处理");
  const session = page.locator("[data-tray-session]").first();
  await expect(session).toContainText("待处理");
  await session.click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls?.includes("tray_open_session") ?? false)).toBe(true);
});
