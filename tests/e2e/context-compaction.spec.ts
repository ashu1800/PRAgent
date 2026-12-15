import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

// 只放行完成事件，不让后续模型回复或历史重载掩盖统计刷新延迟。
async function holdAfterCompaction(page: Page) {
  const release = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    window.__PRAGENT_MOCK__!.afterCompaction = gate.promise;
    return gate.resolve;
  });
  return () => release.evaluate((resolve) => resolve());
}

async function expectCompactedContext(page: Page) {
  await expect(page.getByRole("heading", { level: 1 })).toContainText("5.7k / 200k tokens");
  await expect(page.getByText("当前分支已压缩次数：1", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "缓存与用量" })).toHaveCount(0);
}

test("automatic compaction updates the context meter and context page during the run", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const contextMeter = page.locator('button[aria-label^="上下文已用"]');
  await expect(contextMeter).toBeVisible();
  await expect(contextMeter).not.toHaveAttribute("aria-label", "上下文已用 3%");
  const resume = await holdAfterCompaction(page);

  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试自动压缩上下文");
  await composer.press("Enter");

  await expect(contextMeter).toHaveAttribute("aria-label", "上下文已用 3%");
  await openMainView(page, "上下文");
  await expectCompactedContext(page);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await resume();
});

test("manual compaction applies context statistics before reloading session history", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await openMainView(page, "上下文");

  await expect(page.getByText("当前分支已压缩次数：0", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "缓存与用量" })).toBeVisible();
  const resume = await holdAfterCompaction(page);
  const loadCount = () => page.evaluate(
    () => window.__PRAGENT_MOCK__!.calls.filter((call) => call === "session_load").length,
  );
  const loadsBefore = await loadCount();
  const compact = page.getByRole("button", { name: "立即压缩上下文", exact: true });
  await compact.click();

  await expectCompactedContext(page);
  await expect(compact).toBeEnabled();
  expect(await loadCount()).toBe(loadsBefore);

  await resume();
  await expect.poll(loadCount).toBeGreaterThan(loadsBefore);
  await openMainView(page, "对话");
  await expect(page.getByRole("button", { name: "上下文已用 3%", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^已完成/, expanded: false }).click();
  await page.getByRole("button", { name: /上下文已压缩 · 已摘要/ }).click();
  await expect(page.getByText("手动压缩摘要", { exact: true })).toBeVisible();
});
