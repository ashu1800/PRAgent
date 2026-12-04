import { expect, test } from "@playwright/test";

const spacerHeight = () =>
  Math.round(
    document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0
  );

test("releases the absorb spacer automatically once a run settles, leaving no dead air", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?scenario=long&speed=slow");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await composer.fill("验证结束后不再留白");
  await composer.press("Enter");

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), {
    timeout: 60_000,
  }).toBe(0);

  // No wheel, click, or key press: the spacer must release on its own.
  await expect.poll(() => page.evaluate(spacerHeight), { timeout: 6_000 }).toBe(0);

  // The scroll container is left pinned to the bottom, so the newest reply sits just
  // above the docked composer instead of floating above blank space.
  const layout = await page.evaluate(() => {
    const spacer = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]');
    let scroller = spacer?.parentElement ?? null;
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
      scroller = scroller.parentElement;
    }
    const turns = Array.from(document.querySelectorAll<HTMLElement>("[data-turn-id]"));
    const lastTurn = turns[turns.length - 1] ?? null;
    if (!scroller || !lastTurn) return null;
    const box = scroller.getBoundingClientRect();
    return {
      distanceToBottom: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
      lastTurnGap: Math.round(box.bottom - lastTurn.getBoundingClientRect().bottom),
    };
  });
  expect(layout).not.toBeNull();
  expect(layout!.distanceToBottom).toBeLessThanOrEqual(2);
  // Anything taller than the composer plus its padding would be visible dead air.
  expect(layout!.lastTurnGap).toBeLessThanOrEqual(180);
});
