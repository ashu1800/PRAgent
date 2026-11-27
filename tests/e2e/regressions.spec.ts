import { expect, test, type Page } from "@playwright/test";

// Behaviour regressions from docs/06 §5.3, run against the browser IPC mock.
// They guard fixes from the 2026-11-27 review so the view-layer rewrite can't silently undo them.

type Probe = { calls: string[]; activeRuns: number };

const probe = (page: Page) => page.evaluate(() => window.__PRAGENT_MOCK__ as unknown as Probe);
const callCount = async (page: Page, cmd: string) => (await probe(page)).calls.filter((c) => c === cmd).length;

/** Distance in px between the chat scroller's viewport bottom and its content bottom. */
const distanceFromBottom = (page: Page) =>
  page.evaluate(() => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) throw new Error("chat scroll container not found");
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  });

const composer = (page: Page) => page.locator("textarea").first();

async function open(page: Page, query: string) {
  await page.goto(`/?${query}`);
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
}

async function waitForRunsToFinish(page: Page) {
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 20_000 }).toBe(0);
}

test("chat stays pinned to the bottom while a reply streams", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);

  await composer(page).fill("继续检查下一个模块");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);

  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(600);
    expect(await distanceFromBottom(page)).toBeLessThan(4);
  }
  await waitForRunsToFinish(page);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

test("scrolling up mid-stream is respected, and reaching the bottom re-pins", async ({ page }) => {
  await open(page, "scenario=long&theme=dark&speed=slow");
  await composer(page).fill("再检查一遍");
  await composer(page).press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  await page.waitForTimeout(400);

  const scroller = page.locator("[data-turn-id]").first();
  await scroller.hover();
  await page.mouse.wheel(0, -1500);
  await page.waitForTimeout(1500);
  const releasedAt = await distanceFromBottom(page);
  expect(releasedAt).toBeGreaterThan(200);

  await page.waitForTimeout(1500);
  // Streaming content kept arriving; the view must not have been yanked back down.
  expect(await distanceFromBottom(page)).toBeGreaterThanOrEqual(releasedAt);

  await page.mouse.wheel(0, 100_000);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
  await waitForRunsToFinish(page);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(4);
});

test("long sessions render a window, not every entry", async ({ page }) => {
  await open(page, "scenario=long&theme=dark");
  // 160 turns × 4 entries = 640 entries, above the 300-entry window.
  await expect(page.locator('[data-turn-id="lu159"]').first()).toBeAttached();
  await expect(page.locator('[data-turn-id="lu0"]')).toHaveCount(0);
});

test("one Enter burst submits exactly once", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await composer(page).fill("只发一次");
  // Two keydowns in the same task, before React can clear the draft or flip to "running".
  await composer(page).evaluate((ta) => {
    for (let i = 0; i < 2; i++) {
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }
  });
  await waitForRunsToFinish(page);
  expect(await callCount(page, "agent_prompt")).toBe(1);
});

test("terminal survives switching workbench tabs", async ({ page }) => {
  await open(page, "scenario=session&theme=dark");
  await page.getByRole("button", { name: "终端" }).click();
  const term = page.locator(".xterm").first();
  await expect(term).toBeVisible();
  await expect(term).toContainText("mock");
  await term.evaluate((el) => el.setAttribute("data-regression-marker", "1"));

  await page.getByRole("button", { name: "变更" }).click();
  await expect(term).toBeHidden();
  await page.getByRole("button", { name: "终端" }).click();

  await expect(page.locator('.xterm[data-regression-marker="1"]')).toBeVisible();
  await expect(term).toContainText("mock");
  expect(await callCount(page, "terminal_spawn")).toBe(1);
  expect(await callCount(page, "terminal_kill")).toBe(0);
});
