import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

const panel = (page: Page) => page.locator("#main-view-terminal");
const workspace = (page: Page, name: string) => page.locator("aside").first().getByRole("button", { name, exact: true });
const calls = (page: Page, command: string) => page.evaluate((cmd) => {
  const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
  return mock.calls.filter((call) => call === cmd).length;
}, command);

async function switchTo(page: Page, other: boolean) {
  const group = workspace(page, other ? "another-repo" : "pragent-sample");
  if (await group.getAttribute("aria-expanded") === "false") await group.click();
  const session = page.locator("aside").first().getByRole("button", { name: other ? "排查终端乱码" : "修复 formatDuration" });
  await session.click();
  await expect(session).toHaveAttribute("aria-current", "page");
  await openMainView(page, "终端");
  await expect(panel(page).locator(".xterm:visible")).toContainText(other ? "another-repo" : "pragent-sample");
}

async function removeHome(page: Page) {
  await workspace(page, "pragent-sample").locator("xpath=..").getByRole("button", { name: "更多工作区操作" }).click();
  await page.getByRole("menuitem", { name: "删除工作区" }).click();
  return page.getByRole("alertdialog");
}

test("从变更和文件预览启动子目录终端，不向已有进程发送命令", async ({ page }) => {
  await page.goto("/?scenario=session");
  await openMainView(page, "变更");
  const changes = page.locator("#main-view-changes");
  await changes.getByRole("button", { name: /^src\/lib\/format\.ts/ }).click();
  const launch = { name: "在文件所在目录新建终端" };
  await changes.getByRole("button", launch).click();
  const tabs = panel(page).getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await expect(panel(page).locator(".xterm:visible")).toContainText("pragent-sample/src/lib");
  await openMainView(page, "变更");
  await changes.getByRole("button", { name: "在文件视图中打开" }).click();
  await page.locator("#main-view-files").getByRole("button", launch).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(tabs.nth(1)).toContainText("src/lib");
  expect(await calls(page, "terminal_spawn")).toBe(2);
  expect(await calls(page, "terminal_write")).toBe(0);
  expect(await calls(page, "terminal_kill")).toBe(0);
});

test("工作区往返保留活动终端、历史和后台输出，取消关闭不终止进程", async ({ page }) => {
  await page.goto("/?scenario=session");
  await openMainView(page, "终端");
  const term = panel(page);
  const tabs = term.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await term.getByRole("button", { name: "新建终端" }).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await term.locator(".xterm:visible .xterm-helper-textarea").focus();
  await page.keyboard.type("before-switch");
  await expect(term.locator(".xterm:visible")).toContainText("before-switch");
  await switchTo(page, true);
  await expect(tabs).toHaveCount(1);
  await page.evaluate(async () => {
    const path = "/src/lib/tauri.ts";
    await (await import(path)).api.terminalWrite("term-2", "-background");
  });
  await switchTo(page, false);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(term.locator(".xterm:visible")).toContainText("before-switch-background");
  expect(await calls(page, "terminal_spawn")).toBe(3);
  const close = term.getByRole("button", { name: "关闭终端" }).last();
  await close.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("终止");
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await calls(page, "terminal_kill")).toBe(0);
  await close.click();
  await dialog.getByRole("button", { name: "关闭终端" }).click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  expect(await calls(page, "terminal_kill")).toBe(1);
});

test("延迟启动不抢焦点；移除后台工作区只终止已确认的终端", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(workspace(page, "pragent-sample")).toBeVisible();
  const gate = await page.evaluateHandle(() => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, ...args: unknown[]) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const original = ipc.invoke;
    const hold = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    ipc.invoke = async (cmd, ...args) => {
      if (cmd !== "terminal_spawn") return original.call(ipc, cmd, ...args);
      ipc.invoke = original;
      const result = await original.call(ipc, cmd, ...args);
      captured.resolve();
      await hold.promise;
      return result;
    };
    return { captured: captured.promise, release: hold.resolve };
  });
  await openMainView(page, "终端");
  await gate.evaluate((g) => g.captured);
  await switchTo(page, true);
  await removeHome(page);
  await expect(page.getByText(/终端正在启动/)).toBeVisible();
  await gate.evaluate((g) => g.release());
  await expect(panel(page).locator(".xterm")).toHaveCount(2);
  await expect(panel(page).locator(".xterm:visible")).toContainText("another-repo");
  const dialog = await removeHome(page);
  await expect(dialog).toContainText("1 个终端");
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await calls(page, "terminal_kill")).toBe(0);
  await removeHome(page);
  await dialog.getByRole("button", { name: "确定" }).click();
  await expect(workspace(page, "pragent-sample")).toHaveCount(0);
  await expect(panel(page).locator(".xterm")).toHaveCount(1);
  await expect(panel(page).locator(".xterm:visible")).toContainText("another-repo");
  expect(await calls(page, "terminal_kill")).toBe(1);
});
