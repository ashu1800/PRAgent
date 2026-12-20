import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

// 离屏画布不能再次 getContext；只在测试中复制像素，不影响应用的动画时钟。
const backdropStats = () => {
  const el = document.querySelector<HTMLCanvasElement>("[data-aurora-wave]")!;
  const copy = document.createElement("canvas");
  copy.width = el.width;
  copy.height = 1;
  const ctx = copy.getContext("2d")!;
  ctx.drawImage(el, 0, -Math.floor(el.height * 0.8));
  const row = ctx.getImageData(0, 0, el.width, 1).data;
  let lit = 0;
  for (let i = 3; i < row.length; i += 4) {
    if (row[i] > 8) lit++;
  }
  return { width: el.width, cssWidth: el.clientWidth, lit };
};

const openWorkerBackdrop = async (page: Page) => {
  await page.goto("/?scenario=long&theme=dark");
  const canvas = page.locator("[data-aurora-wave]");
  await expect(canvas).toHaveAttribute("data-renderer", "worker-webgl2");
  return page.workers().find((worker) => worker.url().includes("aurora.worker"))!;
};

for (const theme of ["light", "dark"]) {
  test(`the ${theme} aurora keeps its 2D appearance when the worker takes over`, async ({ page }) => {
    // 两种绘制器暂停在相同起始相位。先保留 2D 启动画布，再放行 Worker。
    await page.emulateMedia({ reducedMotion: "reduce" });
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { resume = resolve; });
    await page.route("**/aurora.worker.ts*", async (route) => {
      await ready;
      await route.continue();
    });
    await page.goto(`/?scenario=session&theme=${theme}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const canvas = page.locator("[data-aurora-wave]");
    await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
    const reference = await canvas.elementHandle();
    resume();
    await expect(canvas).toHaveAttribute("data-renderer", "worker-webgl2");
    await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
    const diff = await canvas.evaluate((el: HTMLCanvasElement, original: HTMLCanvasElement) => {
      const { width, height } = original;
      const copy = document.createElement("canvas");
      copy.width = width;
      copy.height = height;
      const ctx = copy.getContext("2d")!;
      ctx.drawImage(el, 0, 0);
      const next = ctx.getImageData(0, 0, width, height).data;
      const prev = original.getContext("2d")!.getImageData(0, 0, width, height).data;
      const bg = document.documentElement.dataset.theme === "dark" ? 18 : 245;
      let error = 0, top = 0;
      // 透明处的 RGB 没有意义，比较叠在同一底色上的实际颜色。
      for (let i = 0; i < next.length; i += 4) {
        if (i < width * 4) top = Math.max(top, next[i + 3]);
        for (let c = i; c < i + 3; c++) {
          error += Math.abs((next[c] - bg) * next[i + 3] - (prev[c] - bg) * prev[i + 3]) / 255;
        }
      }
      return { mean: error / (width * height * 3), top };
    }, reference);
    expect(diff.top).toBeLessThanOrEqual(1);
    expect(diff.mean).toBeLessThan(2);
  });
}

test("switching light and dark while streaming keeps the worker and loads matching aurora effects", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const editor = page.locator("[data-composer-input]");
  await editor.fill("长思考：切换明暗主题");
  await editor.press("Enter");
  await expect(page.locator(".pragent-composer-beam")).toBeVisible();
  for (const theme of ["dark", "light"] as const) {
    const sources = await page.evaluate(async (theme) => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setTheme(theme);
      const image = async (selector: string, pseudo?: string) => {
        const background = getComputedStyle(document.querySelector(selector)!, pseudo).backgroundImage;
        const asset = new Image();
        asset.src = background.slice(5, -2); // url("…")
        await asset.decode();
        return new URL(asset.src).pathname;
      };
      return Promise.all([
        image(".pragent-composer-beam", "::after"),
        image(".pragent-stop-btn", "::before"),
        image(".pragent-running-orb-ring"),
      ]);
    }, theme);
    expect(sources).toEqual([`/aurora/beam-${theme}.webp`, `/aurora/ring-${theme}.webp`, `/aurora/ring-${theme}.webp`]);
  }
  expect(page.workers()).toContain(worker);
});

test("dynamic backdrop stays painted while resizing and redraws after it settles", async ({ page }) => {
  await openWorkerBackdrop(page);
  const canvas = page.locator("[data-aurora-wave]");
  await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  const initial = await page.evaluate(backdropStats);

  // Resize the canvas box directly so the assertion does not depend on window-manager timing.
  await canvas.evaluate((el) => { el.style.width = "760px"; });
  await page.waitForTimeout(30);

  const during = await page.evaluate(backdropStats);
  expect(during.cssWidth).toBe(760);
  // While resizing, keep the previous bitmap (CSS stretches it) instead of clearing the canvas.
  expect(during.width).toBe(initial.width);
  expect(during.lit).toBeGreaterThan(0);

  const expectedDpr = await page.evaluate(() => Math.min(window.devicePixelRatio || 1, 1.5));
  await expect
    .poll(async () => (await page.evaluate(backdropStats)).width, { timeout: 2000 })
    .toBe(Math.round(760 * expectedDpr));
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    ...page.viewportSize()!, deviceScaleFactor: 2, mobile: false,
  });
  await expect.poll(async () => (await page.evaluate(backdropStats)).width).toBe(760 * 1.5);
});

test("switching presets releases the aurora worker and preserves the five 2D backdrops", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const canvas = page.locator("[data-aurora-wave]");
  let closed = false;
  worker.on("close", () => { closed = true; });
  for (const preset of ["claude", "deepseek", "forest", "dusk", "rose", "aurora"] as const) {
    await page.evaluate(async (palettePreset) => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setExperiencePrefs({ palettePreset });
    }, preset);
    await expect(canvas).toHaveAttribute("data-theme-backdrop", preset);
    await expect(canvas).toHaveAttribute("data-renderer", preset === "aurora" ? "worker-webgl2" : "canvas2d");
    await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  }
  await expect.poll(() => closed).toBe(true);
});

test("the chat backdrop pauses for typing but keeps drawing when the visible window loses focus", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const editor = page.locator("[data-composer-input]");
  await editor.focus();
  const draws = await worker.evaluateHandle(() => {
    const gl = WebGL2RenderingContext.prototype;
    const draw = gl.drawArraysInstanced;
    let count = 0;
    gl.drawArraysInstanced = function (...args) { count++; draw.apply(this, args); };
    return () => count;
  });
  const count = () => draws.evaluate((read) => read());
  await expect.poll(count).toBeGreaterThan(0);
  await editor.pressSequentially("typ");
  const held = await count();
  await editor.pressSequentially("ing", { delay: 15 });
  expect(await count()).toBe(held);
  await expect(editor).toHaveText("typing");
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  await expect.poll(count).toBeGreaterThan(held);

  await page.evaluate(() => { document.documentElement.dataset.windowBlur = "true"; });
  await expect.poll(count).toBeGreaterThan(await count() + 1);
  const setHidden = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await setHidden(true);
  const hidden = await count();
  await page.waitForTimeout(160);
  expect(await count()).toBe(hidden);
  await setHidden(false);
  await expect.poll(count).toBeGreaterThan(hidden);
  await openMainView(page, "文件");
  const paused = await count();
  await page.waitForTimeout(160);
  expect(await count()).toBe(paused);
  await openMainView(page, "对话");
  await expect.poll(count).toBeGreaterThan(paused);
  await page.evaluate(() => { document.documentElement.dataset.motion = "reduced"; });
  const reduced = await count();
  await page.waitForTimeout(160);
  expect(await count()).toBe(reduced);
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  await page.emulateMedia({ forcedColors: "active" });
  await expect(page.locator("[data-aurora-wave]")).toBeHidden();
});

test("the aurora worker draws during a busy UI frame and recovers from GPU context loss", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const frames = await worker.evaluateHandle(() => {
    const times: number[] = [];
    const gl = WebGL2RenderingContext.prototype;
    const draw = gl.drawArraysInstanced;
    let context: WebGL2RenderingContext;
    gl.drawArraysInstanced = function (...args) {
      context = this;
      times.push(performance.timeOrigin + performance.now());
      draw.apply(this, args);
    };
    return { times, lose: () => context.getExtension("WEBGL_lose_context")!.loseContext() };
  });
  const editor = page.locator("[data-composer-input]");
  await editor.fill("长思考：验证绘制与正文互不阻塞");
  await editor.press("Enter");
  await expect(page.locator("[data-thinking-streaming]")).toBeVisible();
  await expect.poll(() => frames.evaluate(({ times }) => times.length)).toBeGreaterThan(2);
  const range = await page.evaluate(() => {
    const start = performance.now();
    // 只阻塞主线程，不按本机帧率设门槛。
    while (performance.now() - start < 180) { /* 模拟耗时同步布局 */ }
    return [performance.timeOrigin + start, performance.timeOrigin + performance.now()];
  });
  const active = await frames.evaluate(({ times }, [a, b]) => times.filter((t) => t > a && t < b).length, range);
  expect(active).toBeGreaterThan(1);

  const canvas = page.locator("[data-aurora-wave]");
  await frames.evaluate(({ lose }) => lose());
  await expect(canvas).toHaveAttribute("data-renderer", "webgl2");
  await canvas.evaluate((el: HTMLCanvasElement) => el.getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext());
  await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
});

test("a blocked worker and unavailable WebGL leave a working 2D backdrop", async ({ page }) => {
  await page.route("**/aurora.worker.ts*", (route) => route.abort());
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...args: unknown[]) {
      return kind === "webgl2" ? null : getContext.call(this, kind, ...args);
    } as typeof getContext;
  });
  const failed = page.waitForEvent("requestfailed", (request) => request.url().includes("aurora.worker"));
  await page.goto("/?scenario=session");
  await failed;
  const canvas = page.locator("[data-aurora-wave]");
  await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
  // 首帧也走 2D，需观察后续绘制以确认没有停在占位图上。
  const draws = await page.evaluateHandle(() => {
    const ctx = CanvasRenderingContext2D.prototype;
    const clear = ctx.clearRect;
    let count = 0;
    ctx.clearRect = function (...args) {
      if (this.canvas.dataset.auroraWave) count++;
      clear.apply(this, args);
    };
    return () => count;
  });
  await expect.poll(() => draws.evaluate((read) => read())).toBeGreaterThan(1);
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
});

for (const scenario of ["empty", "session"]) {
  test(`${scenario} canvas follows display density without a viewport resize and rests behind Files`, async ({ page }) => {
    const home = scenario === "empty";
    const selector = home ? ".ui-hero-aura + canvas" : "[data-aurora-wave]";
    // 继续覆盖首页涟漪和其余五套主题的同步 Canvas 2D 路径。
    await page.addInitScript(() => {
      localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset: "forest" }));
    });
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
