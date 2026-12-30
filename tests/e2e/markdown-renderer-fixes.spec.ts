import { expect, test, type Page } from "@playwright/test";

async function open(page: Page) {
  await page.goto("/?scenario=session&theme=light");
  await page.waitForFunction(() => Boolean((window as unknown as { __PRAGENT_MOCK__?: unknown }).__PRAGENT_MOCK__));
  await expect(page.locator("[data-turn-id]").first()).toBeVisible({ timeout: 60_000 });
}

async function setAnswer(page: Page, text: string) {
  await page.evaluate(async (content) => {
    const url = performance.getEntriesByType("resource").find(
      (resource) => new URL(resource.name).pathname === "/src/stores/useSessionStore.ts"
    )!.name;
    const { useSessionStore } = await import(url);
    const { current } = useSessionStore.getState();
    const entries = structuredClone(current.linearEntries);
    const answer = entries.find((entry: { id: string }) => entry.id === "a4");
    answer.message.content[0].text = content;
    useSessionStore.setState({ current: { ...current, linearEntries: entries } });
  }, text);
}

test("wide table keeps the copy button visible at the scroller's top-right while scrolling and copies TSV", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  const wideTable = [
    "| 序号 | " + Array.from({ length: 10 }, (_, i) => `第${i}列超长表头标题内容`).join(" | ") + " |",
    "| --- | " + Array.from({ length: 10 }, () => "---").join(" | ") + " |",
    "| 1 | " + Array.from({ length: 10 }, (_, i) => `第${i}列的超长单元格内容用于撑开横向滚动条`).join(" | ") + " |",
  ].join("\n");
  await setAnswer(page, wideTable);
  const shell = page.locator("[data-turn-id]").last().locator(".pragent-table-shell").last();
  const scroller = shell.locator(".pragent-table-scroll");
  await expect(shell.locator("table")).toBeVisible();
  const measure = async () => {
    return scroller.evaluate((el) => {
      const shellEl = el.closest(".pragent-table-shell")!;
      const btn = shellEl.querySelector(".pragent-table-copy-btn") as HTMLElement;
      const sr = el.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return {
        visibleInScroller: br.left >= sr.left && br.right <= sr.right - 4,
        leftRel: Math.round(br.left - sr.left),
        opaqueBg: getComputedStyle(btn).backgroundColor !== "rgba(0, 0, 0, 0)",
      };
    });
  };
  const before = await measure();
  expect(before.visibleInScroller).toBe(true);
  expect(before.opaqueBg).toBe(true);
  await scroller.evaluate((el) => { el.scrollLeft = 1200; });
  await page.waitForTimeout(100);
  const after = await measure();
  expect(after.visibleInScroller).toBe(true);
  expect(Math.abs(after.leftRel - before.leftRel)).toBeLessThanOrEqual(2);
  await shell.locator(".pragent-table-copy-btn").click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip.split("\n")[0]).toContain("第0列超长表头标题内容");
  expect(clip.split("\n").length).toBe(2);
});

test("worker pending fallback shows readable plain text without raw Markdown syntax", async ({ page }) => {
  await open(page);
  const gate = Promise.withResolvers<void>();
  await page.route("**/content.worker.ts*", async (route) => { await gate.promise; await route.continue(); });
  const rawDoc = ("# 大标题符号测试\n\n包含 **加粗文字** 与 [链接文字](https://example.com) 以及表格：\n\n| 列甲 | 列乙 |\n| --- | --- |\n| 甲1 | 乙1 |\n\n").repeat(60);
  try {
    await setAnswer(page, rawDoc);
    const pending = page.locator("[data-turn-id]").last().locator("[data-markdown-pending]").first();
    await expect(pending).toBeVisible({ timeout: 10_000 });
    const text = (await pending.textContent()) ?? "";
    expect(text).toContain("大标题符号测试");
    expect(text).toContain("加粗文字");
    expect(text).toContain("链接文字");
    expect(text).not.toContain("# 大标题");
    expect(text).not.toContain("**加粗文字**");
    expect(text).not.toContain("](https://example.com)");
    expect(text).not.toContain("| --- |");
  } finally {
    gate.resolve();
  }
  await expect(page.locator("[data-turn-id]").last().locator("h1").filter({ hasText: "大标题符号测试" }).first()).toBeVisible({ timeout: 20_000 });
});

test("links containing only images and whitespace do not wrap preview buttons in an anchor", async ({ page }) => {
  await open(page);
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==";
  await setAnswer(page, `[![a](${png}) ![b](${png})](https://example.com)\n\n[![](${png})](https://example.com)`);
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.locator('button[aria-haspopup="dialog"]')).toHaveCount(3, { timeout: 15_000 });
  await expect(turn.locator(".prose-dsh a button, .prose-dsh button a")).toHaveCount(0);
});

test("protocol-relative remote images are fetched as https instead of failing immediately", async ({ page }) => {
  await open(page);
  // Stub the Tauri invoke for preview_remote_image to return a valid tiny PNG
  await page.evaluate(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    (api as unknown as { previewRemoteImage: (url: string) => Promise<{ data: string; mimeType: string }> }).previewRemoteImage =
      async (url: string) => {
        (window as unknown as { __lastRemoteUrl?: string }).__lastRemoteUrl = url;
        return { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==", mimeType: "image/png" };
      };
  });
  await setAnswer(page, "![cdn](//cdn.example.com/pic.png)");
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.locator('button[aria-haspopup="dialog"] img')).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => (window as unknown as { __lastRemoteUrl?: string }).__lastRemoteUrl)).toBe("https://cdn.example.com/pic.png");
  await expect(turn.locator(".lucide-image-off")).toHaveCount(0);
});
