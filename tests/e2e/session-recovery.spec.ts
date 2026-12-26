import { test, expect, type Page } from "@playwright/test";

async function restore(page: Page, reason: "length" | "aborted" | "error" | "unfinished" | "history" | "empty") {
  await page.evaluate(async (reason) => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current } = useSessionStore.getState();
    const entries = current.linearEntries.slice();
    const last = entries.pop();
    if (reason !== "unfinished" && reason !== "history") {
      entries.push({ ...last, message: { ...last.message, stopReason: reason } });
    }
    useSessionStore.setState({ current: {
      ...current, linearEntries: reason === "empty" ? [] : entries,
      hasUnknownToolOutcomes: reason === "history",
      loadWarnings: reason === "history" || reason === "empty" ? ["incomplete line", "queue unreadable"] : [],
    } });
  }, reason);
}

const requests = (page: Page) => page.evaluate(() => {
  const mock = (window as unknown as { __PRAGENT_MOCK__: { calls: string[] } }).__PRAGENT_MOCK__;
  return mock.calls.filter((cmd) => ["agent_prompt", "agent_retry"].includes(cmd));
});

test.beforeEach(async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-user-bubble]").first()).toBeVisible();
  await expect(page.locator("[data-recovery]")).toHaveCount(0);
});

test("恢复未完成请求只手动重试原消息，保留草稿", async ({ page }) => {
  const editor = page.locator("[data-composer-input]");
  await editor.fill("勿覆盖这段草稿");
  await restore(page, "unfinished");
  const notice = page.locator('[data-recovery="unfinished"]');
  await expect(notice).toBeInViewport();
  expect(await requests(page)).toEqual([]);
  await notice.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => requests(page)).toEqual(["agent_retry"]);
  await expect(notice).toHaveCount(0);
  await expect(editor).toHaveText("勿覆盖这段草稿");
  await expect(page.locator("[data-user-bubble]")).toHaveCount(1);
});

test("末轮区分已停止、长度上限和失败，关闭提示不触发请求", async ({ page }) => {
  for (const reason of ["aborted", "length", "error"] as const) {
    await restore(page, reason);
    const notice = page.locator(`[data-recovery="${reason}"]`);
    await expect(notice).toContainText({ aborted: "已停止", length: "长度上限", error: "运行出错" }[reason]);
    if (reason !== "error") {
      await expect(notice.getByRole("button", { name: "重试" })).toHaveCount(0);
      await notice.getByRole("button", { name: "补充说明" }).click();
      await expect(page.locator("[data-composer-input]")).toBeFocused();
    }
    await notice.getByRole("button", { name: "关闭" }).click();
    await expect(notice).toHaveCount(0);
  }
  expect(await requests(page)).toEqual([]);
});

test("工具结果不明时提示位于末轮下方，可查看全部读取警告，禁止直接重试", async ({ page }) => {
  await restore(page, "history");
  const notice = page.locator('[data-recovery="history"]');
  await expect(notice).toBeInViewport();
  expect(await notice.evaluate((node) => !!(document.querySelector("[data-turn-id]")!.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await expect(notice).toContainText("无法确认是否执行成功");
  await notice.locator("summary").click();
  await expect(notice.getByText("queue unreadable")).toBeVisible();
  await expect(page.locator(".pragent-run-notice").getByRole("button", { name: "重试" })).toHaveCount(0);
  await notice.getByRole("button", { name: "核对文件变更" }).click();
  await expect(page.locator("#main-view-changes")).toBeVisible();
  expect(await requests(page)).toEqual([]);
});

test("后台仍在运行的请求不提供恢复操作", async ({ page }) => {
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current } = useSessionStore.getState();
    useSessionStore.setState({ activeRunSessionIds: { [current.sessionId]: true } });
  });
  await restore(page, "unfinished");
  await expect(page.locator("[data-recovery]")).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});

test("空历史仍显示读取警告", async ({ page }) => {
  await restore(page, "empty");
  await expect(page.locator("[data-turn-id]")).toHaveCount(0);
  await expect(page.locator('[data-recovery="history"] summary')).toContainText("2 个问题");
});
