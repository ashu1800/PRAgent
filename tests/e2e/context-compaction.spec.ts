import { expect, test, type Page } from "@playwright/test";

// 只放行完成事件，不让后续模型回复或历史重载掩盖统计刷新延迟。
async function holdAfterCompaction(page: Page) {
  const release = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    window.__PRAGENT_MOCK__!.afterCompaction = gate.promise;
    return gate.resolve;
  });
  return () => release.evaluate((resolve) => resolve());
}

test("automatic compaction updates the context meter during the run", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const contextMeter = page.locator('button[aria-label^="上下文已用"]');
  await expect(contextMeter).toBeVisible();
  await expect(contextMeter).not.toHaveAttribute("aria-label", "上下文已用 3%");
  const resume = await holdAfterCompaction(page);

  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试自动压缩上下文");
  await composer.press("Enter");

  await expect(contextMeter).toHaveAttribute("aria-label", "上下文已用 3%");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await resume();
});

test("manual compaction applies context statistics before reloading session history", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const contextMeter = page.locator('button[aria-label^="上下文已用"]');
  await expect(contextMeter).toBeVisible();
  const resume = await holdAfterCompaction(page);
  const loadCount = () => page.evaluate(
    () => window.__PRAGENT_MOCK__!.calls.filter((call) => call === "session_load").length,
  );
  const loadsBefore = await loadCount();

  await contextMeter.press("ControlOrMeta+Shift+c");

  await expect(contextMeter).toHaveAttribute("aria-label", "上下文已用 3%");
  expect(await loadCount()).toBe(loadsBefore);

  await resume();
  await expect.poll(loadCount).toBeGreaterThan(loadsBefore);
  await expect(contextMeter).toHaveAttribute("aria-label", "上下文已用 3%");
  await page.getByRole("button", { name: /^已完成/, expanded: false }).click();
  await page.getByRole("button", { name: /上下文已压缩 · 已摘要/ }).click();
  await expect(page.getByText("手动压缩摘要", { exact: true })).toBeVisible();
});

test("忙碌时提交 /compact 不执行、不误报成功且保留草稿", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/?scenario=session&theme=dark");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.beforeReply = new Promise<void>(() => {}); });
  await composer.fill("占用当前会话");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), { timeout: 30_000 }).toBe(1);

  const compactCalls = () => page.evaluate(() =>
    window.__PRAGENT_MOCK__!.calls.filter((call) => call === "session_compact").length
  );
  const before = await compactCalls();
  await composer.fill("/compact 总结重点");
  await page.locator("[data-composer-box]").click({ position: { x: 10, y: 10 } });
  await composer.press("Escape");
  await composer.press("Control+Enter");
  await page.waitForTimeout(600);

  expect(await compactCalls()).toBe(before);
  await expect(composer).toHaveText("/compact 总结重点");
  await expect(page.locator("[data-toast]").filter({ hasText: "上下文已压缩" })).toHaveCount(0);
  await expect(page.getByText("当前会话正在运行或正在压缩，本次未执行压缩", { exact: true })).toBeVisible();
});

test("压缩阶段描述与手动压缩等待提示符合真实能力，后端报错不误报成功", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  const fixture = await page.evaluateHandle(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const url = performance.getEntriesByType("resource").find((e) => new URL(e.name).pathname === path)?.name ?? path;
    const { useSessionStore } = await import(url);
    const setCompact = (progress: Record<string, unknown>, startedAt = Date.now()) => {
      useSessionStore.setState({
        isCompacting: true,
        compactionStartedAt: startedAt,
        compactionProgress: {
          phase: "preparing", round: 1, completedChunks: 0, totalChunks: 0,
          receivedChars: 0, requestCount: 0, splitCount: 0, ...progress,
        },
      });
    };
    const reset = () => {
      useSessionStore.setState({
        isCompacting: false, compactionStartedAt: null, compactionProgress: null,
      });
    };
    return {
      merging: () => setCompact({ phase: "merging", reason: "auto", round: 2, totalChunks: 2, completedChunks: 1, receivedChars: 1200 }),
      chunks: () => setCompact({ phase: "summarizing", reason: "auto", round: 1, totalChunks: 3, completedChunks: 2, receivedChars: 900 }),
      slowManual: () => setCompact({ phase: "summarizing", reason: "manual", totalChunks: 0, completedChunks: 0, receivedChars: 0 }, Date.now() - 30_000),
      async english() {
        const appPath = "/src/stores/useAppStore.ts";
        const appUrl = performance.getEntriesByType("resource").find((e) => new URL(e.name).pathname === appPath)?.name ?? appPath;
        const { useAppStore } = await import(appUrl);
        useAppStore.getState().setLocale("en");
      },
      failedCompact: async () => {
        reset();
        const apiPath = "/src/lib/tauri.ts";
        const apiUrl = performance.getEntriesByType("resource").find((e) => new URL(e.name).pathname === apiPath)?.name ?? apiPath;
        const { api } = await import(apiUrl);
        const original = api.sessionCompact;
        api.sessionCompact = async (_id, _instr, onEvent) => {
          onEvent({ type: "compactionEnd", entryId: "", summary: "", tokensBefore: 1,
            firstKeptEntryId: "", contextStats: undefined, error: "合成压缩失败原因" });
        };
        let error = "";
        try { await useSessionStore.getState().compactNow(); }
        catch (e) { error = e instanceof Error ? e.message : String(e); }
        finally { api.sessionCompact = original; reset(); }
        return error;
      },
    };
  });

  const card = page.locator("[data-compaction-phase]").first();
  await fixture.evaluate((f: any) => f.merging());
  await expect(card).toBeVisible();
  await expect(card).toContainText("正在合并各段摘要");
  await expect(card).not.toContainText("正在接收摘要内容");

  await fixture.evaluate((f: any) => f.chunks());
  await expect(card).toContainText("已完成 2/3 段摘要");
  await expect(card).not.toContainText("正在接收摘要内容");

  await fixture.evaluate((f: any) => f.slowManual());
  await expect(card).toContainText("手动压缩需等待本次请求完成");
  await expect(card).not.toContainText("可随时停止");

  await fixture.evaluate((f: any) => f.english());
  await expect(card).toContainText("manual compaction must finish this request");
  await expect(card).not.toContainText("stop anytime");

  const error = await fixture.evaluate((f: any) => f.failedCompact());
  expect(error).toBe("合成压缩失败原因");
});
