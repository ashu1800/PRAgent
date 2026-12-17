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

test("completed reply stays put when the process block folds at run end", async ({ page }) => {
  test.setTimeout(30_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?scenario=long&theme=dark");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await composer.fill("测试命令标题");

  await page.evaluate(() => {
    const samples: { t: number; top: number | null; spacer: number }[] = [];
    (window as unknown as { __endMotion: typeof samples }).__endMotion = samples;
    const start = performance.now();
    const tick = () => {
      const answer = Array.from(document.querySelectorAll("p")).find(
        (el) => el.textContent === "已找到代理相关定义。"
      );
      const spacer = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]');
      samples.push({
        t: Math.round(performance.now() - start),
        top: answer ? Math.round(answer.getBoundingClientRect().top) : null,
        spacer: spacer ? Math.round(spacer.getBoundingClientRect().height) : 0,
      });
      if (performance.now() - start < 2800) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), {
    timeout: 10_000,
  }).toBe(0);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const samples = (window as unknown as { __endMotion?: { t: number; spacer: number }[] })
            .__endMotion;
          const last = samples?.[samples.length - 1];
          return Boolean(last && last.t >= 2600 && last.spacer === 0);
        }),
      { timeout: 5_000 }
    )
    .toBe(true);

  const motion = await page.evaluate(() => {
    const samples = (window as unknown as { __endMotion: { top: number | null }[] }).__endMotion;
    const tops = samples.flatMap((sample) => (sample.top === null ? [] : [sample.top]));
    return {
      first: tops[0] ?? null,
      min: Math.min(...tops),
      max: Math.max(...tops),
    };
  });
  expect(motion.first).not.toBeNull();
  // The completed process block collapsing above the answer must not lift it and
  // then drop it when the old bottom spacer is reclaimed.
  expect(motion.max - motion.min).toBeLessThanOrEqual(2);
});
