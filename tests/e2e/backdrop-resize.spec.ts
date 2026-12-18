import { expect, test } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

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

test("the chat backdrop holds its frame during typing and resumes after input stops", async ({ page }) => {
  await page.goto("/?scenario=long");
  const editor = page.locator("[data-composer-input]");
  await editor.focus();
  const draws = await page.locator("[data-aurora-wave]").evaluateHandle((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext("2d")!;
    const clear = ctx.clearRect.bind(ctx);
    let count = 0;
    ctx.clearRect = (...args) => { count++; clear(...args); };
    return () => count;
  });
  await expect.poll(() => draws.evaluate((count) => count())).toBeGreaterThan(0);
  const held = await editor.evaluate(async (_, count) => {
    const start = count();
    for (const letter of "typing") {
      document.execCommand("insertText", false, letter);
      await new Promise(requestAnimationFrame);
    }
    return { start, end: count() };
  }, draws);
  expect(held.end).toBe(held.start);
  await expect(editor).toHaveText("typing");
  expect((await page.evaluate(backdropStats))!.lit).toBeGreaterThan(0);
  await expect.poll(() => draws.evaluate((count) => count())).toBeGreaterThan(held.end);
});

for (const scenario of ["empty", "session"]) {
  test(`${scenario} canvas follows display density without a viewport resize and rests behind Files`, async ({ page }) => {
    const home = scenario === "empty";
    const selector = home ? ".ui-hero-aura + canvas" : "[data-aurora-wave]";
    await page.goto(`/?scenario=${scenario}`);
    const canvas = page.locator(selector);
    await expect(canvas).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const viewport = page.viewportSize()!;
    const density = (deviceScaleFactor: number) => cdp.send("Emulation.setDeviceMetricsOverride", {
      ...viewport, deviceScaleFactor, mobile: false,
    });
    const checkSize = async (ratio: number) => {
      const expected = Math.min(ratio, home ? 2 : 1.5);
      await expect.poll(() => canvas.evaluate((el: HTMLCanvasElement, scale) => {
        const { width, height } = el.getBoundingClientRect();
        return Math.max(Math.abs(el.width - width * scale), Math.abs(el.height - height * scale));
      }, expected)).toBeLessThanOrEqual(1);
    };
    for (const ratio of [1.25, 2, 1.5, 1]) {
      await density(ratio);
      await checkSize(ratio);
    }

    // 切换主视图不卸载聊天。即便此时视口和显示器一起改变，后台画布也不应清空重画。
    await openMainView(page, "文件");
    await expect(canvas).toBeHidden();
    const draws = await canvas.evaluateHandle((el: HTMLCanvasElement) => {
      const ctx = el.getContext("2d")!;
      const clear = ctx.clearRect.bind(ctx);
      let count = 0;
      ctx.clearRect = (...args) => { count++; clear(...args); };
      return () => count;
    });
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.waitForTimeout(250);
    expect(await draws.evaluate((count) => count())).toBe(0);
    await openMainView(page, "对话");
    await expect(canvas).toBeVisible();
    await checkSize(1);
    await expect.poll(() => draws.evaluate((count) => count())).toBeGreaterThan(0);

    // WebView2 的缩放通知可能较晚才送达。密度变化应在同帧打断拖动等待并重绘。
    const sizes = await canvas.evaluate((el: HTMLCanvasElement, count) => {
      const before = el.width;
      const startDraws = count();
      el.style.width = "760px";
      window.dispatchEvent(new Event("resize"));
      const duringDrag = el.width;
      const dragDraws = count() - startDraws;
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1.25 });
      window.dispatchEvent(new Event("resize"));
      return { before, duringDrag, dragDraws, afterZoom: el.width, zoomDraws: count() - startDraws };
    }, draws);
    expect(sizes.duringDrag).toBe(sizes.before);
    expect(sizes.dragDraws).toBe(0);
    expect(sizes.afterZoom).toBe(950);
    expect(sizes.zoomDraws).toBeGreaterThan(0);
  });
}
