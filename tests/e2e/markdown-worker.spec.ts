import { expect, test, type Page } from "@playwright/test";

async function open(page: Page) {
  // 页面 Resource Timing 不一定记录 Worker。直接观察回包，避免把主线程回退判为成功。
  await page.addInitScript(() => {
    const replies: string[] = [];
    Object.assign(window, { contentReplies: replies });
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== "pragent-content") return;
        this.addEventListener("message", ({ data }) => {
          replies.push(data.kind === "markdown" ? data.result.kind : data.kind);
        });
      }
    };
  });
  await page.goto("/?scenario=session&theme=light");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
}

const replies = (page: Page) => page.evaluate(() => (window as Window & { contentReplies: string[] }).contentReplies);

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

test("the worker renders 1000 Markdown table rows, GitHub alerts, local links and escaped HTML", async ({ page }) => {
  await open(page);
  const rows = Array.from({ length: 1000 }, (_, index) => `| ${index} | row-${index} |`);
  const content = [
    "> [!NOTE]",
    "> safely rendered alert",
    "",
    "docs/guide.md and [blocked](javascript:alert) and &amp; $$x^2$$",
    "",
    "<img src=x onerror=window.__markdownXss=true>",
    "",
    "| id | name |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
  await setAnswer(page, content);
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.locator(".pragent-table-shell table tbody tr")).toHaveCount(1000);
  await expect(turn.locator('[data-alert-kind="NOTE"]')).toContainText("safely rendered alert");
  await expect(turn.locator(".pragent-table-shell table tbody tr").last()).toContainText("row-999");
  await expect(turn.locator('.pragent-file-chip[title="docs/guide.md"]')).toHaveCount(1);
  await expect(turn.locator('.katex')).toHaveCount(1);
  await expect(turn.locator('a[href^="javascript:"]')).toHaveCount(0);
  expect(await replies(page)).toContain("tree");
  await expect(turn.locator("img[onerror]")).toHaveCount(0);
  expect(await page.evaluate(() => Boolean((window as Window & { __markdownXss?: boolean }).__markdownXss))).toBe(false);
  await expect(turn.locator("[data-markdown-pending]")).toHaveCount(0);
});

test("chat Shiki highlighting is supplied by the shared content worker", async ({ page }) => {
  await open(page);
  await setAnswer(page, "```ts\nconst workerHighlight: number = 42;\n```");
  const block = page.locator("[data-turn-id]").last().locator(".md-code-block");
  await expect(block.locator(".shiki .line")).toContainText("workerHighlight");
  expect(page.workers().filter((worker) => worker.url().includes("content.worker"))).toHaveLength(1);
  expect(await replies(page)).toContain("highlight");
  expect(await replies(page)).not.toContain("failure");
});

test("large replies share a worker across formulas, code blocks and a theme change", async ({ page }) => {
  await open(page);
  const prose = "检查长回复中的顺序和完整性。".repeat(7200);
  const formulas = Array.from({ length: 64 }, (_, i) => `$$x_{${i}}^2$$`);
  const blocks = Array.from({ length: 3 }, (_, i) =>
    "```ts\n" + `const value${i} = 42;\n`.repeat(240) + "```");
  blocks.push("```ts\n" + "x".repeat(40_001) + "\n```");
  await setAnswer(page, [prose, ...formulas, ...blocks, "最终内容😀"].join("\n\n"));
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.locator(".katex")).toHaveCount(formulas.length, { timeout: 20_000 });
  await page.getByRole("button", { name: /^外观主题:/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.locator("[data-composer-input]").fill("保持输入");
  await expect(turn.locator(".md-code-block .shiki.tokyo-night")).toHaveCount(3, { timeout: 20_000 });
  await expect(turn.locator(".md-code-block").last().locator(".shiki")).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toHaveText("保持输入");
  expect(await turn.locator(".prose-dsh p").first().textContent()).toBe(prose);
  await expect(turn.locator(".prose-dsh p").last()).toHaveText("最终内容😀");
  expect(page.workers().filter((worker) => worker.url().includes("content.worker"))).toHaveLength(1);
  expect(await replies(page)).not.toContain("failure");
});

test("switching sessions discards a delayed Markdown result without waiting for worker startup", async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  await page.route("**/content.worker.ts*", async (route) => {
    await gate.promise;
    await route.continue();
  });
  await open(page);
  const sidebar = page.locator("aside").first();
  const other = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  try {
    await setAnswer(page, "未完成的旧会话".repeat(700));
    await expect(page.locator("[data-markdown-pending]").last()).toContainText("未完成的旧会话");
    await other.click();
    await expect(other).toHaveAttribute("aria-current", "page");
  } finally {
    gate.resolve();
  }
  // 同一 Worker 的后续任务完成时，先前任务已经释放，不应再写回已离开的会话。
  await page.evaluate(async () => {
    const { highlightCodeHtml } = await import("/src/lib/shiki.ts");
    await highlightCodeHtml("const session = 2;", "ts", "light");
  });
  expect(await replies(page)).toContain("highlight");
  await expect(page.getByText(/未完成的旧会话/)).toHaveCount(0);
});

test("a blocked content worker falls back without losing Markdown or code", async ({ page }) => {
  await page.route("**/content.worker.ts*", (route) => route.abort());
  await open(page);
  const content = "A longer ordinary paragraph to force the deferred Markdown worker path. ".repeat(70)
    + "\n\ntypescript code:\n\n```ts\nconst fallbackText = 42;\n```";
  await setAnswer(page, content);
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn).toContainText("A longer ordinary paragraph");
  await expect(turn).toContainText("fallbackText");
  await expect(turn.locator("[data-markdown-pending]")).toHaveCount(0);
  await expect(turn.locator(".md-code-block .shiki .line")).toContainText("fallbackText");
  expect(await replies(page)).toEqual([]);
});
