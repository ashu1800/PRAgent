import { expect, test, type Page, type Worker } from "@playwright/test";
import { PALETTE_PRESETS, type PalettePreset } from "../../src/lib/experiencePrefs";
import { openMainView } from "./main-view-helpers";

const selectPreset = (page: Page, preset: PalettePreset) => page.addInitScript((palettePreset) => {
  localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset }));
}, preset);

// Neutral Blue (harness) is a static palette without a dynamic backdrop canvas.
const BACKDROP_PRESETS = PALETTE_PRESETS.filter((preset) => preset !== "harness");

const disableMainWebGL = () => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...args: unknown[]) {
    return kind === "webgl2" ? null : getContext.call(this, kind, ...args);
  } as typeof getContext;
};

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

// 测试专用合成帧时钟：只替换 Worker 收到的 rAF 时间戳，真实绘制照常进行。
const workerFrameClock = `
(() => {
  const realRaf = self.requestAnimationFrame.bind(self);
  const state = { stepMs: null, clock: 0 };
  self.__backdropFrameClock = state;
  self.requestAnimationFrame = (callback) => realRaf((timestamp) => {
    if (state.stepMs === null) {
      callback(timestamp);
      return;
    }
    state.clock = state.clock === 0 ? timestamp : state.clock + state.stepMs;
    callback(state.clock);
  });
})();
`;

const appearances = BACKDROP_PRESETS.flatMap((preset) => ["light", "dark"].map((theme) => ({ preset, theme })));
for (const { preset, theme } of appearances) {
  test(`the ${theme} ${preset} keeps its 2D appearance when the worker takes over`, async ({ page }) => {
    await selectPreset(page, preset);
    // 冻结 Worker 的帧时钟，让 2D 启动画布与 Worker 首帧停留在同一起始相位。
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { resume = resolve; });
    await page.route("**/aurora.worker.ts*", async (route) => {
      await ready;
      const response = await route.fetch();
      const body = await response.text();
      await route.fulfill({ response, body: `${body}\nself.requestAnimationFrame = () => 0;\n` });
    });
    await page.goto(`/?scenario=session&theme=${theme}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const canvas = page.locator("[data-aurora-wave]");
    await expect(canvas).toHaveAttribute("data-theme-backdrop", preset);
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
      let error = 0, squared = 0, top = 0;
      // 透明处的 RGB 没有意义，比较叠在同一底色上的实际颜色。
      for (let i = 0; i < next.length; i += 4) {
        if (i < width * 4) top = Math.max(top, next[i + 3]);
        for (let c = i; c < i + 3; c++) {
          const delta = ((next[c] - bg) * next[i + 3] - (prev[c] - bg) * prev[i + 3]) / 255;
          error += Math.abs(delta);
          squared += delta * delta;
        }
      }
      const channels = width * height * 3;
      return { mean: error / channels, rms: Math.sqrt(squared / channels), top };
    }, reference);
    expect(diff.top).toBeLessThanOrEqual(1);
    expect(diff.mean).toBeLessThan(2);
    // 放大局部偏差，避免细线、星点等元素缺失却被整屏均值掩盖。
    expect(diff.rms).toBeLessThan(3);
  });
}

test("the visible 2D preview tracks theme and pixel density while the worker loads", async ({ page }) => {
  await selectPreset(page, "forest");
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => { resume = resolve; });
  await page.route("**/aurora.worker.ts*", async (route) => {
    await ready;
    await route.continue();
  });
  const canvas = page.locator("[data-aurora-wave]");
  try {
    await page.goto("/?scenario=session&theme=light", { waitUntil: "domcontentloaded" });
    await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
    const stats = await canvas.evaluate(async (el: HTMLCanvasElement) => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      const ctx = el.getContext("2d")!;
      const pixels = () => ctx.getImageData(0, Math.floor(el.height * 0.8), el.width, 1).data;
      const light = pixels();
      useAppStore.getState().setTheme("dark");
      const dark = pixels();
      const originalWidth = el.width;
      Object.defineProperty(window, "devicePixelRatio", { value: 1.5, configurable: true });
      window.dispatchEvent(new Event("resize"));
      return { originalWidth, width: el.width, changed: dark.some((value, i) => value !== light[i]) };
    });
    expect(stats.changed).toBe(true);
    expect(stats.width).toBe(Math.round(stats.originalWidth * 1.5));
    await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
  } finally {
    resume();
  }
  await expect(canvas).toHaveAttribute("data-renderer", "worker-webgl2");
  await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  const { width, cssWidth } = await page.evaluate(backdropStats);
  expect(width).toBe(Math.round(cssWidth * 1.5));
});

test("all WebGL2 scenes reveal new detail, animate continuously and redraw the same phase", async ({ page }) => {
  // 固定时刻在独立离屏画布读像素，不受页面动画、Worker 调度或显示器刷新率影响。
  await page.route("**/backdrop-test", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto("/backdrop-test");
  for (const preset of BACKDROP_PRESETS) {
    await test.step(preset, async () => {
      const results = await page.evaluate(async (preset) => {
        const { createBackdropGL } = await import("/src/lib/backdrop/auroraGL.ts");
        const { BACKDROP_START_SECONDS } = await import("/src/lib/backdrop/playback.ts");
        const canvas = new OffscreenCanvas(1, 1);
        const painter = createBackdropGL(canvas, preset);
        if (!painter) throw new Error(`Failed to initialize ${preset} WebGL2`);
        const gl = canvas.getContext("webgl2")!;
        const sample = (time: number) => {
          painter.draw(time);
          const { width, height } = canvas;
          const pixels = new Uint8Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          return pixels;
        };
        try {
          return [false, true].map((dark) => {
            painter.configure({ width: 640, height: 180, dpr: 1.25, dark, running: false });
            const first = sample(BACKDROP_START_SECONDS);
            const frame = sample(4.2);
            const next = sample(4.2 + 1 / 60);
            const later = sample(6.1);
            const repeat = sample(4.2);
            let top = 0, revealed = 0, step = 0, movement = 0;
            // 用透明度检查覆盖范围和帧间变化，不绑定特定显卡的颜色舍入。
            const pixels = canvas.width * canvas.height;
            for (let i = 3; i < frame.length; i += 4) {
              if (i >= frame.length - canvas.width * 4) top = Math.max(top, frame[i], later[i]);
              if (frame[i] - first[i] > 12) revealed++;
              step += Math.abs(next[i] - frame[i]);
              movement += Math.abs(later[i] - frame[i]);
            }
            return {
              dark, top, revealed: revealed / pixels, step: step / pixels, movement: movement / pixels,
              repeatable: frame.every((value, i) => Math.abs(value - repeat[i]) <= 1), error: gl.getError(),
            };
          });
        } finally {
          painter.dispose();
        }
      }, preset);
      for (const { dark, top, revealed, step, movement, repeatable, error } of results) {
        const label = `${preset} ${dark ? "dark" : "light"}`;
        expect(error, label).toBe(0);
        expect(top, label).toBeLessThanOrEqual(1);
        // 排除只有少数粒子变化、停在 2D 首帧或每帧重新随机化的情况。
        expect(revealed, label).toBeGreaterThan(0.25);
        expect(movement, label).toBeGreaterThan(3);
        expect(step, label).toBeGreaterThan(0);
        expect(step, label).toBeLessThan(movement / 5);
        expect(repeatable, label).toBe(true);
      }
    });
  }
});

test("switching light and dark while streaming keeps the worker and loads matching aurora effects", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const editor = page.locator("[data-composer-input]");
  await editor.fill("长思考：切换明暗主题");
  await editor.press("Enter");
  const beam = page.locator(".pragent-composer-beam");
  await expect(beam).toBeVisible();
  await expect(beam).toHaveCSS("mask-clip", "content-box, border-box");
  await expect(beam).toHaveCSS("mask-composite", /^exclude/);
  await expect(beam).toHaveCSS("mask-image", /^url\(.+\), url\(/);
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate(async (theme) => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setTheme(theme);
    }, theme);
    // 浏览器在取得旧快照后才切换 DOM 主题。样式一提交就读取素材，不等淡入结束。
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const { sources, alpha } = await page.evaluate(async () => {
      const image = async (selector: string, pseudo?: string) => {
        const background = getComputedStyle(document.querySelector(selector)!, pseudo).backgroundImage;
        const asset = new Image();
        asset.src = background.slice(5, -2); // url("…")
        await asset.decode();
        return asset;
      };
      const assets = await Promise.all([
        image(".pragent-composer-beam", "::after"),
        image(".pragent-stop-btn", "::before"),
      ]);
      // 透明角不能在重新导出时丢失，也不能侵入光环的可见边缘。
      const ring = assets[1];
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.drawImage(ring, 0, 0);
      const row = ctx.getImageData(0, 0, ring.width, 1).data;
      return {
        sources: assets.map((asset) => new URL(asset.src).pathname),
        alpha: [row[3], row[(ring.width / 2) * 4 + 3]],
      };
    });
    expect(alpha).toEqual([0, 255]);
    expect(sources).toEqual([`/aurora/beam-${theme}.webp`, `/aurora/ring-${theme}.webp`]);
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

test("the aurora worker lowers resolution on sustained slow frames and steps back up without restarting", async ({ page }) => {
  await page.route("**/aurora.worker.ts*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({ response, body: `${body}\n${workerFrameClock}` });
  });
  await page.goto("/?scenario=long&theme=dark");
  const canvas = page.locator("[data-aurora-wave]");
  await expect(canvas).toHaveAttribute("data-renderer", "worker-webgl2");
  await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  const worker = page.workers().find((candidate) => candidate.url().includes("aurora.worker"))!;
  let closed = false;
  worker.on("close", () => { closed = true; });
  const initial = await page.evaluate(backdropStats);
  // 与 worker 降档后的最终分辨率一致：0.5 倍像素比。
  const lowestWidth = await canvas.evaluate((el: HTMLCanvasElement) => {
    const width = Math.max(1, Math.round(el.getBoundingClientRect().width));
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    return Math.round(width * dpr * 0.5);
  });
  const setFrameStep = (stepMs: number) => worker.evaluate((value) => {
    (self as unknown as { __backdropFrameClock: { stepMs: number | null } }).__backdropFrameClock.stepMs = value;
  }, stepMs);

  // 80 ms 的合成帧间隔低于 60 FPS 与 30 FPS 两档目标，逐档降到最低分辨率。
  await setFrameStep(80);
  await expect.poll(async () => (await page.evaluate(backdropStats)).width, { timeout: 10_000 }).toBe(lowestWidth);
  expect(lowestWidth).toBeLessThan(initial.width);
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  expect(closed).toBe(false);
  expect(page.workers()).toContain(worker);

  // 恢复 60 Hz 帧间隔后逐档升回原分辨率，期间画布持续绘制且 Worker 未重启。
  await setFrameStep(1000 / 60);
  await expect.poll(async () => (await page.evaluate(backdropStats)).width, { timeout: 30_000 }).toBe(initial.width);
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  expect(closed).toBe(false);
  expect(page.workers()).toContain(worker);
});

test("switching presets releases each worker and animates every WebGL2 backdrop", async ({ page }) => {
  let worker = await openWorkerBackdrop(page);
  const canvas = page.locator("[data-aurora-wave]");
  const shell = page.locator(".pragent-composer-shell").first();
  for (const preset of [...BACKDROP_PRESETS.slice(1), BACKDROP_PRESETS[0]]) {
    let closed = false;
    worker.on("close", () => { closed = true; });
    await page.evaluate(async (palettePreset) => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setExperiencePrefs({ palettePreset });
    }, preset);
    await expect(canvas).toHaveAttribute("data-theme-backdrop", preset);
    await expect(canvas).toHaveAttribute("data-renderer", "worker-webgl2");
    await expect.poll(() => closed).toBe(true);
    const active = page.workers().filter((candidate) => candidate.url().includes("aurora.worker"));
    expect(active).toHaveLength(1);
    worker = active[0];
    const draws = await worker.evaluateHandle(() => {
      const gl = WebGL2RenderingContext.prototype;
      const draw = gl.drawArraysInstanced;
      let frames = 0;
      gl.drawArraysInstanced = function (...args) { frames++; draw.apply(this, args); };
      return () => frames;
    });
    await expect.poll(() => draws.evaluate((read) => read())).toBeGreaterThan(1);
    await shell.hover();
    const glow = await shell.evaluate((el) => getComputedStyle(el, "::after").backgroundImage);
    expect(glow).toMatch(/^radial-gradient\(/);
    expect(glow.includes("in srgb")).toBe(preset === "aurora");
    await expect.poll(async () => (await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  }
});

const trackBackdropDraws = async (worker: Worker) => {
  const draws = await worker.evaluateHandle(() => {
    const gl = WebGL2RenderingContext.prototype;
    const draw = gl.drawArraysInstanced;
    const drawArrays = gl.drawArrays;
    let count = 0;
    gl.drawArraysInstanced = function (...args) { count++; draw.apply(this, args); };
    gl.drawArrays = function (...args) { count++; drawArrays.apply(this, args); };
    return () => count;
  });
  return () => draws.evaluate((read) => read());
};

test("运行中跨过长会话阈值并切回后，输入框两侧的背景持续绘制", async ({ page }) => {
  const count = await trackBackdropDraws(await openWorkerBackdrop(page));
  const shell = page.locator(".pragent-composer-shell").first();
  const showSession = async (size: number) => {
    await page.evaluate(async (length) => {
      const path = "/src/stores/useSessionStore.ts";
      const { useSessionStore } = await import(path);
      const runPath = "/src/stores/sessionRunState.ts";
      const { createEmptyRunState, projectRunState } = await import(runPath);
      const current = useSessionStore.getState().current;
      const sessionId = length === 1 ? "mock-short" : "mock-long";
      const run = { ...createEmptyRunState(), isRunning: sessionId === "mock-long" };
      const linearEntries = Array.from({ length }, (_, i) => ({ ...current.linearEntries[0], id: `turn-${i}` }));
      useSessionStore.setState({
        current: { ...current, sessionId, linearEntries, activeLeafId: linearEntries[length - 1].id },
        ...projectRunState(sessionId, run),
      });
    }, size);
    if (size === 1) await expect(shell).not.toHaveAttribute("data-running", "true");
    else await expect(shell).toHaveAttribute("data-running", "true");
    await expect.poll(count, { message: `${size} 条记录时应继续绘制` }).toBeGreaterThan(await count() + 10);
  };
  await showSession(1200);
  await showSession(1201);
  await showSession(1);
  await showSession(1201);
});

test("the aurora worker keeps drawing during typing and while the visible window loses focus", async ({ page }) => {
  const worker = await openWorkerBackdrop(page);
  const editor = page.locator("[data-composer-input]");
  await editor.focus();
  const count = await trackBackdropDraws(worker);
  await expect.poll(count).toBeGreaterThan(0);
  await editor.pressSequentially("typ");
  const before = await count();
  await editor.pressSequentially("ing", { delay: 60 });
  expect(await count()).toBeGreaterThan(before);
  await expect(editor).toHaveText("typing");
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);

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

test("a blocked worker uses the selected preset on main WebGL2 and recovers to 2D", async ({ page }) => {
  await selectPreset(page, "dusk");
  await page.route("**/aurora.worker.ts*", (route) => route.abort());
  await page.goto("/?scenario=session&theme=light");
  const canvas = page.locator('[data-theme-backdrop="dusk"]');
  await expect(canvas).toHaveAttribute("data-renderer", "webgl2");
  // 主线程 WebGL 在合成后会清空绘图缓冲区，在实际绘制的同一帧读取一行。
  const lit = await canvas.evaluate((el: HTMLCanvasElement) => new Promise<boolean>((resolve) => {
    const gl = el.getContext("webgl2")!;
    const draw = gl.drawArraysInstanced;
    gl.drawArraysInstanced = function (...args) {
      draw.apply(this, args);
      gl.drawArraysInstanced = draw;
      const row = new Uint8Array(el.width * 4);
      gl.readPixels(0, Math.floor(el.height * 0.2), el.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, row);
      resolve(row.some((alpha, i) => i % 4 === 3 && alpha > 8));
    };
  }));
  expect(lit).toBe(true);
  await canvas.evaluate((el: HTMLCanvasElement) => el.getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext());
  await expect(canvas).toHaveAttribute("data-renderer", "canvas2d");
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
});

test("a blocked worker and unavailable WebGL leave a working 2D backdrop", async ({ page }) => {
  await page.route("**/aurora.worker.ts*", (route) => route.abort());
  await page.addInitScript(disableMainWebGL);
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
  const count = () => draws.evaluate((read) => read());
  await expect.poll(count).toBeGreaterThan(1);
  const editor = page.locator("[data-composer-input]");
  await editor.pressSequentially("typ");
  const held = await count();
  await editor.pressSequentially("ing", { delay: 15 });
  expect(await count()).toBe(held);
  expect((await page.evaluate(backdropStats)).lit).toBeGreaterThan(0);
  await expect.poll(count).toBeGreaterThan(held);
});

for (const scenario of ["empty", "session"]) {
  test(`${scenario} canvas follows display density without a viewport resize and rests behind Files`, async ({ page }) => {
    const home = scenario === "empty";
    const selector = home ? ".ui-hero-aura + canvas" : "[data-aurora-wave]";
    // 这里断言同帧同步重绘，显式走 2D 回退。离屏画布的异步缩放另有覆盖。
    await selectPreset(page, "forest");
    if (!home) {
      await page.addInitScript(disableMainWebGL);
      await page.addInitScript(() => {
        Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", { value: undefined });
      });
    }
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
