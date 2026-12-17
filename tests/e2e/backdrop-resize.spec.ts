import { expect, test } from "@playwright/test";

const backdropStats = () =>
  (() => {
    const el = document.querySelector<HTMLCanvasElement>("[data-aurora-wave]");
    if (!el) return null;
    const ctx = el.getContext("2d");
    if (!ctx) return null;
    const row = ctx.getImageData(0, Math.floor(el.height * 0.8), el.width, 1).data;
    let lit = 0;
    for (let i = 3; i < row.length; i += 4) {
      if (row[i] > 8) lit += 1;
    }
    return { width: el.width, cssWidth: el.clientWidth, lit };
  })();

test("dynamic backdrop stays painted while resizing and redraws after it settles", async ({ page }) => {
  await page.goto("/?scenario=session");
  const canvas = page.locator("[data-aurora-wave]");
  await expect(canvas).toBeVisible();
  await page.waitForTimeout(150);

  const initial = await page.evaluate(backdropStats);
  expect(initial).not.toBeNull();
  expect(initial!.lit).toBeGreaterThan(0);

  // Resize the canvas box directly so the assertion does not depend on window-manager timing.
  await page.evaluate(() => {
    document.querySelector<HTMLCanvasElement>("[data-aurora-wave]")!.style.width = "760px";
  });
  await page.waitForTimeout(30);

  const during = await page.evaluate(backdropStats);
  expect(during).not.toBeNull();
  expect(during!.cssWidth).toBe(760);
  // While resizing, keep the previous bitmap (CSS stretches it) instead of clearing the canvas.
  expect(during!.width).toBe(initial!.width);
  expect(during!.lit).toBeGreaterThan(0);

  const expectedDpr = await page.evaluate(() => Math.min(window.devicePixelRatio || 1, 1.5));
  await expect
    .poll(async () => (await page.evaluate(backdropStats))?.width ?? 0, { timeout: 2000 })
    .toBe(Math.round(760 * expectedDpr));
  const settled = await page.evaluate(backdropStats);
  expect(settled!.lit).toBeGreaterThan(0);
});
