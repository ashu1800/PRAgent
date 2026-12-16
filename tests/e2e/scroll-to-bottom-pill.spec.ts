import { expect, test, type Page } from "@playwright/test";

// The "back to bottom" hint answers one question: is there conversation below what the reader
// can see? It used to mirror the auto-stick flag, which is sticky history state rather than a
// position, so it stayed on screen while the reader was already at (or inside the slack of) the
// bottom. These tests pin the hint to the live scroll position in both directions.
//
// Cases 1, 2 and 5 fail on the pre-fix code; case 4 fails if the in-animation guard is removed;
// case 3 is a behaviour guard on a path that fires no scroll event.

type Metrics = { scrollTop: number; floor: number; distance: number };

declare global {
  interface Window {
    __PILL_MISSING__?: Array<Record<string, unknown>>;
  }
}

/**
 * Scroll metrics of the chat scroller, or `null` when it cannot be found.
 *
 * A missing scroller inside `expect.poll` would abort the poll with an exception, so it is
 * reported as "not yet" and recorded for the end-of-test assertion instead.
 */
const metrics = (page: Page) =>
  page.evaluate((): Metrics | null => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) {
      const chain: string[] = [];
      let node = turn?.parentElement ?? null;
      for (let i = 0; node && i < 8; i += 1) {
        chain.push(`${node.tagName}.${String(node.className).slice(0, 48)}|${getComputedStyle(node).overflowY}`);
        node = node.parentElement;
      }
      (window.__PILL_MISSING__ ??= []).push({
        turnCount: document.querySelectorAll("[data-turn-id]").length,
        hasSpacer: Boolean(document.querySelector('[data-bottom-spacer="true"]')),
        hasComposer: Boolean(document.querySelector("[data-composer-input]")),
        runs: window.__PRAGENT_MOCK__?.activeRuns ?? -1,
        href: window.location.href,
        chain,
      });
      return null;
    }
    const floor = Math.max(0, el.scrollHeight - el.clientHeight);
    return { scrollTop: el.scrollTop, floor, distance: floor - el.scrollTop };
  });

const distance = async (page: Page) => (await metrics(page))?.distance ?? -1;

/**
 * The hint's own state. It fades with a CSS transition, so read the flag rather than the pixels:
 * `aria-hidden` flips in the same commit as the visibility prop.
 */
const hintShown = (page: Page) =>
  page.evaluate(() => {
    const button = document.querySelector<HTMLElement>(".pragent-scroll-pill");
    return Boolean(button) && button.getAttribute("aria-hidden") !== "true";
  });

/** Let the queued scroll event and its animation frame run. */
const frames = (page: Page, count = 3) =>
  page.evaluate(async (n) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }
  }, count);

/**
 * Parks the reader `px` above the floor by writing `scrollTop`, the same gesture a scrollbar
 * drag or trackpad nudge produces. `hover()` is deliberately not used: it scrolls its target
 * into view first, which would move the reader to the top instead.
 */
const parkAboveFloor = (page: Page, px: number) =>
  page.evaluate((offset) => {
    const turn = document.querySelector("[data-turn-id]");
    let el = turn?.parentElement ?? null;
    while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
    if (!el) throw new Error("chat scroll container not found");
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - offset);
    return el.scrollTop;
  }, px);

async function open(page: Page, query: string) {
  await page.goto(`/?${query}`);
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await expect.poll(() => distance(page)).toBeLessThan(4);
}

async function expectScrollerNeverMissing(page: Page) {
  const missing = await page.evaluate(() => window.__PILL_MISSING__ ?? []);
  expect(missing, `chat scroller disappeared: ${JSON.stringify(missing.slice(0, 2))}`).toEqual([]);
}

test("hides the hint once the reader scrolls back inside the bottom slack, without moving them", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark");
  await parkAboveFloor(page, 400);
  await frames(page);
  expect(await distance(page)).toBeGreaterThan(64);
  await expect.poll(() => hintShown(page)).toBe(true);

  // Scrollbar drag back down to 30px above the floor: inside the slack every other rule treats
  // as "at the bottom", but outside the 4px the re-stick path demands.
  const parked = await parkAboveFloor(page, 30);
  await frames(page);

  const after = await metrics(page);
  expect(after).not.toBeNull();
  expect(after!.distance).toBeGreaterThan(4);
  expect(after!.distance).toBeLessThanOrEqual(64);
  expect(await hintShown(page)).toBe(false);
  // Hiding the hint must not re-pin: the reader stays exactly where they stopped.
  expect(Math.abs(after!.scrollTop - parked)).toBeLessThan(1);
  await expectScrollerNeverMissing(page);
});

test("hides the hint when a jump to the newest turn clamps the reader to the bottom", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark");
  await parkAboveFloor(page, 400);
  await frames(page);
  await expect.poll(() => hintShown(page)).toBe(true);

  // The newest turn is shorter than the viewport, so aligning its top clamps to the floor.
  await page.locator("[data-turn-nav-mark]").last().click();
  await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
  // The jump suppresses auto-stick for 800ms; nothing below the reader must bring the hint back.
  await page.waitForTimeout(900);
  await frames(page);

  expect(await distance(page)).toBeLessThanOrEqual(2);
  expect(await hintShown(page)).toBe(false);
  await expectScrollerNeverMissing(page);
});

test("hides the hint when a taller viewport clamps the reader to the bottom", async ({ page }) => {
  // Behaviour guard, not a reproduction: the pre-fix code also passed this because its scroll
  // reconciliation observed the viewport resize and re-pinned the reader. It stays so the
  // positional hint keeps working on a path that fires no scroll event.
  await page.setViewportSize({ width: 1347, height: 932 });
  await open(page, "scenario=long&theme=dark");
  await parkAboveFloor(page, 150);
  await frames(page);
  expect(await distance(page)).toBeGreaterThan(64);
  await expect.poll(() => hintShown(page)).toBe(true);

  // Growing the window drops the floor below the reader: the browser clamps them onto it
  // without any reader gesture, which the old sticky flag could not observe.
  await page.setViewportSize({ width: 1347, height: 1500 });
  await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
  await frames(page);

  expect(await hintShown(page)).toBe(false);
  await expectScrollerNeverMissing(page);
});

test("keeps the hint hidden while the click animates to the bottom, then restores it when the reader scrolls up again", async ({
  page,
}) => {
  await open(page, "scenario=long&theme=dark");
  await parkAboveFloor(page, 4000);
  await frames(page);
  await expect.poll(() => hintShown(page)).toBe(true);

  const hint = page.locator(".pragent-scroll-pill");
  await hint.click();
  // Hidden the moment it is clicked, and for the whole animation: the reader is still outside
  // the slack mid-flight, which must not bring back the button they just pressed.
  expect(await hintShown(page)).toBe(false);
  await expect.poll(() => distance(page), { timeout: 10_000 }).toBeLessThanOrEqual(2);
  await page.waitForTimeout(700);
  expect(await hintShown(page)).toBe(false);

  // The dismissal is not sticky: scrolling back up brings the hint back.
  await parkAboveFloor(page, 400);
  await frames(page);
  await expect.poll(() => hintShown(page)).toBe(true);
  await expectScrollerNeverMissing(page);
});

test("keeps the hint hidden while only bottom spacer air is below the visible conversation", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "scenario=long&theme=dark&speed=slow");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("再检查下一个模块");
  await composer.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns ?? 0))
    .toBe(1);

  // Wait for an auto-collapsed thinking block to leave bottom spacer air while the run
  // continues, with the viewport still pinned to the scroll floor.
  await page.waitForFunction(
    () => {
      const spacerPx =
        document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0;
      const turn = document.querySelector("[data-turn-id]");
      let el = turn?.parentElement ?? null;
      while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
      return (
        Boolean(el) &&
        spacerPx >= 90 &&
        !document.querySelector("[data-stream-turn]") &&
        (window.__PRAGENT_MOCK__?.activeRuns ?? 0) === 1 &&
        Math.abs(el!.scrollHeight - el!.clientHeight - el!.scrollTop) < 4
      );
    },
    undefined,
    { timeout: 60_000 }
  );
  expect(await hintShown(page)).toBe(false);
  const liveSpacerPx = await page.evaluate(() =>
    Math.round(
      document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0
    )
  );

  // Park just inside the blank spacer, more than the 64px slack above the floor while the
  // newest content is still fully visible above the composer. There is nothing to return to.
  const insideAir = Math.max(70, liveSpacerPx - 5);
  await parkAboveFloor(page, insideAir);
  await frames(page);
  const parkedInAir = await metrics(page);
  expect(parkedInAir).not.toBeNull();
  expect(parkedInAir!.distance).toBeGreaterThan(64);
  expect(await hintShown(page)).toBe(false);

  // Scrolling past the blank spacer pushes real conversation behind the composer: now show it.
  await parkAboveFloor(page, liveSpacerPx + 150);
  await frames(page);
  await expect.poll(() => hintShown(page)).toBe(true);
});

test("keeps a small upward hold during streaming and brings the hint back once content passes the slack", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "scenario=long&theme=dark&speed=slow");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("再检查下一个模块");
  await composer.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns ?? 0))
    .toBe(1);
  await page.waitForTimeout(400);

  const nudged = await parkAboveFloor(page, 36);
  await frames(page);

  const held = await metrics(page);
  expect(held).not.toBeNull();
  expect(held!.distance).toBeGreaterThan(4);
  expect(held!.distance).toBeLessThanOrEqual(64);
  expect(await hintShown(page)).toBe(false);

  // Streaming continues underneath the parked reader: they must not be snapped back down.
  await page.waitForTimeout(1200);
  const stillHeld = await metrics(page);
  expect(stillHeld!.scrollTop).toBeLessThanOrEqual(nudged + 4);
  expect(stillHeld!.distance).toBeGreaterThan(4);

  // Once the stream has pushed more than the slack below them, the hint returns by itself.
  await expect.poll(() => hintShown(page), { timeout: 30_000 }).toBe(true);
  await expectScrollerNeverMissing(page);
});
