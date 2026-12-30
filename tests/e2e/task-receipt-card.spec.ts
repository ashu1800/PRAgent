import { expect, test } from "@playwright/test";

test("historical task receipt card renders read-only rows without inert buttons", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await page.evaluate(async () => {
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    const reactUrl = resources.find((url) => /\/deps\/react\.js(\?|$)/.test(url));
    const reactDomUrl = resources.find((url) => /\/deps\/react-dom_client\.js(\?|$)/.test(url));
    if (!reactUrl || !reactDomUrl) throw new Error("未找到 Vite 预构建的 React 模块");
    const [ReactModule, ReactDomModule, mod, i18n] = await Promise.all([
      import(reactUrl),
      import(reactDomUrl),
      import("/src/components/timeline/TaskReceiptCard.tsx"),
      import("/src/lib/i18n.ts"),
    ]);
    const React = ReactModule.default ?? ReactModule;
    const ReactDom = ReactDomModule.default ?? ReactDomModule;
    const host = document.createElement("div");
    host.id = "f46-receipt-card";
    document.body.append(host);
    ReactDom.createRoot(host).render(React.createElement(mod.TaskReceiptCard, {
      receipt: {
        version: 1,
        tree: "tree-1",
        title: "任务进度回执",
        branch: "main",
        before: 0.2,
        after: 0.65,
        at: Date.now(),
        previousAt: Date.now() - 125_000,
        total: 5,
        tasks: [
          { id: "t1", title: "第一项任务", status: "done", before: 0, after: 1, note: "已完成" },
          { id: "t2", title: "第二项任务", status: "active", before: 0.1, after: 0.4, note: "" },
          { id: "t3", title: "第三项任务", status: "blocked", before: 0.2, after: 0.25, note: "等待确认" },
        ],
      },
    }));
    (window as unknown as { __f46I18n: typeof i18n }).__f46I18n = i18n;
  });

  const card = page.locator("#f46-receipt-card section[aria-label='任务进度回执']");
  await expect(card).toBeVisible();
  await expect(card.getByText("第一项任务", { exact: true })).toBeVisible();
  await expect(card.getByText("第二项任务", { exact: true })).toBeVisible();
  await expect(card.getByText("第三项任务", { exact: true })).toBeVisible();
  await expect(card.locator("button")).toHaveCount(0);
  await expect(card.locator("li > div")).toHaveCount(3);

  const keysExist = await page.evaluate(() => {
    const mod = (window as unknown as { __f46I18n: Record<string, unknown> }).__f46I18n;
    const dicts = Object.values(mod).filter((v) => v && typeof v === "object");
    const hits: string[] = [];
    for (const dict of dicts) {
      const record = dict as Record<string, unknown>;
      for (const key of ["tl.openTaskTree", "tl.taskUpdateMore"]) {
        if (key in record) hits.push(key);
      }
    }
    return hits;
  });
  expect(keysExist).toEqual([]);
});
