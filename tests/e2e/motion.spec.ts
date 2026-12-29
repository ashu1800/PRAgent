import { expect, test } from "@playwright/test";
import { LANDSCAPE_PNG } from "../../src/mocks/fixtures";
import { openMainView } from "./main-view-helpers";

const features = /\/src\/lib\/motionFeatures\.ts/;

test("a delayed Motion chunk never hides the first menu or replaces its focused option", async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  let loads = 0;
  await page.route(features, async (route) => {
    loads++;
    await gate.promise;
    await route.continue();
  });
  await page.goto("/?scenario=session");
  const trigger = page.getByRole("button", { name: "切换主题", exact: true });
  await expect(trigger).toBeVisible();
  expect(loads).toBe(0);
  await trigger.press("ArrowDown");
  const selected = page.getByRole("menuitemradio", { checked: true });
  await expect(selected).toBeFocused();
  await expect(selected).toBeVisible();
  await expect.poll(() => loads).toBe(1);
  const option = await selected.elementHandle();
  const loaded = page.waitForResponse(features);
  gate.resolve();
  await loaded;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await option!.evaluate((element) => element.isConnected && document.activeElement === element)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(page.locator(".pragent-theme-picker")).toHaveCount(0);
});

test("blocked layout features leave settings, popovers and dismissal usable", async ({ page }) => {
  await page.route(features, (route) => route.abort());
  await page.goto("/?scenario=session");
  const tab = page.locator("#main-tab-chat");
  await tab.press("Control+Comma");
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".pragent-settings-dialog")).toHaveCount(0);
  await expect(tab).toBeFocused();
  const trigger = page.getByRole("button", { name: "切换主题", exact: true });
  await trigger.click();
  await expect(page.getByRole("menuitemradio", { checked: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".pragent-theme-picker")).toHaveCount(0);
});

test("motion preference interrupts settings exits, sidebar reversals and future transitions", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await page.locator("#main-tab-chat").press("Control+Comma");
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Comma");
  await expect(dialog).toBeVisible();
  await expect(page.locator(".pragent-settings-dialog")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".pragent-settings-dialog")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const collapse = page.getByRole("button", { name: /收起侧边栏/ });
  await collapse.click();
  await page.keyboard.press("Control+b");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(collapse).toBeVisible();
  const aside = page.locator(".pragent-desktop-sidebar aside");
  await expect.poll(() => aside.evaluate((el) => el.getAnimations().length)).toBe(0);
  await expect(aside).toHaveCSS("width", "288px");
  await openMainView(page, "计划");
  await expect(page.locator("#main-view-plan")).toBeVisible();
  await expect(page.locator("[data-view-transition]")).toHaveCount(0);
});

for (const capability of ["native", "missing", "throw"] as const) {
  test(`view transitions preserve the last theme, draft and image controls (${capability})`, async ({ page }) => {
    await page.addInitScript((mode) => {
      const start = document.startViewTransition?.bind(document);
      const scenes: string[] = [];
      Object.assign(window, { scenes });
      Object.defineProperty(document, "startViewTransition", {
        value: mode === "missing" ? undefined : (apply: () => void) => {
          scenes.push(document.documentElement.dataset.viewTransition ?? "");
          if (mode === "throw") throw new Error("snapshot unavailable");
          const transition = start(apply);
          const scene = scenes.at(-1);
          void transition.ready.then(() => {
            for (const name of ["pragent-canvas", "pragent-image"]) {
              if (document.getAnimations().some((item) =>
                (item.effect as KeyframeEffect)?.pseudoElement === `::view-transition-group(${name})`
              )) scenes.push(`${scene}:ready`);
            }
          }, () => {});
          return transition;
        },
      });
    }, capability);
    await page.goto("/?scenario=session&chatImages&theme=light");
    const composer = page.locator("[data-composer-input]");
    await composer.fill("保留这段输入");
    const root = page.locator("html");
    const brightness = page.getByRole("button", { name: /^外观主题:/ });
    for (const expected of ["dark", "light", "dark"]) {
      const applied = await brightness.evaluate((button: HTMLButtonElement) => {
        button.click();
        return document.documentElement.dataset.theme;
      });
      expect(applied).toBe(expected);
    }
    await expect(root).toHaveAttribute("data-theme", "dark");
    await openMainView(page, "计划");
    await expect(page.locator("#main-view-plan")).toBeVisible();
    await openMainView(page, "对话");
    await expect(composer).toHaveText("保留这段输入");
    const image = page.getByRole("button", { name: "预览图片：工作区图片" });
    await expect(image.locator("img")).toHaveJSProperty("naturalWidth", 80);
    await image.click();
    const preview = page.getByRole("dialog", { name: "预览图片" });
    await expect(preview).toBeVisible();
    if (capability === "native") await expect(page.locator("[data-view-transition]")).toHaveCount(0);
    await preview.getByRole("button", { name: "放大" }).click();
    await expect(preview).toContainText("125%");
    const frame = preview.locator(".pragent-lightbox-frame");
    const box = (await frame.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 15, y + 8);
    const imageLayer = frame.locator(".pragent-lightbox-image");
    await expect(imageLayer).toHaveCSS("transition-duration", "0s");
    await expect.poll(() => imageLayer.evaluate((el) => {
      const transform = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      return [Math.round(transform.m41), Math.round(transform.m42)];
    })).toEqual([15, 8]);
    await page.mouse.up();
    await page.keyboard.press("Escape");
    await expect(image).toBeFocused();
    await expect(page.locator("[data-view-transition], [data-shared-image]")).toHaveCount(0);
    const scenes = await page.evaluate(() => (window as unknown as { scenes: string[] }).scenes);
    if (capability === "missing") expect(scenes).toEqual([]);
    else expect(scenes).toEqual(expect.arrayContaining(["main", "image"]));
    expect(scenes).not.toContain("theme");
    if (capability === "native") expect(scenes).toContain("image:ready");
  });
}

for (const entry of ["markdown", "draft", "sent"] as const) {
  test(`shared image returns to the original thumbnail (${entry})`, async ({ page }) => {
    await page.goto("/?scenario=session&chatImages");
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    let trigger = page.getByRole("button", { name: "预览图片：工作区图片" });
    if (entry !== "markdown") {
      await page.locator('#main-view-chat input[type="file"][accept*="image/png"]').setInputFiles({
        name: "preview.png", mimeType: "image/png", buffer: Buffer.from(LANDSCAPE_PNG, "base64"),
      });
      trigger = page.locator(".pragent-attachment-preview");
      await expect(trigger).toBeVisible();
      if (entry === "sent") {
        await composer.fill("预览转场测试");
        await composer.press("Enter");
        trigger = page.locator("[data-user-image-gallery]").last().locator("button").first();
        await expect(trigger).toBeVisible();
        await expect(page.locator('[data-turn-id^="pending-"]')).toHaveCount(0);
      }
    }
    await trigger.locator("img").evaluate(async (thumb: HTMLImageElement) => {
      await thumb.decode();
      const start = document.startViewTransition.bind(document);
      const owners: string[][] = [];
      Object.assign(window, { owners });
      const capture = () => {
        const images = [thumb, ...document.querySelectorAll(".pragent-lightbox-frame img")];
        owners.push(images.filter((img) => getComputedStyle(img).viewTransitionName === "pragent-image")
          .map((img) => img === thumb ? "thumb" : "preview"));
      };
      Object.defineProperty(document, "startViewTransition", {
        value: (apply: () => void) => {
          if (document.documentElement.dataset.viewTransition !== "image") return start(apply);
          capture();
          // 在 DOM 提交后立即记录，等退场节点卸载再检查会掩盖归属错误。
          const transition = start(() => { apply(); capture(); });
          void transition.ready.catch(() => owners.push(["skipped"]));
          return transition;
        },
      });
    });
    const markers = page.locator("[data-view-transition], [data-shared-image], [data-view-capture]");
    await trigger.click();
    await expect(page.getByRole("dialog", { name: "预览图片" })).toBeVisible();
    await expect(markers).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(markers).toHaveCount(0);
    await expect(page.locator(".pragent-lightbox-backdrop")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { owners: string[][] }).owners))
      .toEqual([["thumb"], ["preview"], ["preview"], ["thumb"]]);
  });
}

test("reducing motion during a send reveals the bubble and cancels every flight layer", async ({ page }) => {
  await page.goto("/?scenario=empty");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("首条消息在飞行中关闭动效");
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector("[data-send-flight-ghost]")) return;
      observer.disconnect();
      document.documentElement.dataset.motion = "reduced";
    });
    observer.observe(document.body, { subtree: true, childList: true });
  });
  await composer.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
  await expect(page.locator("[data-user-bubble]").last()).toHaveCSS("opacity", "1");
  await expect(page.locator("[data-send-flight-ghost], [data-send-flight-ribbon], [data-send-flight-ring], [data-view-transition]")).toHaveCount(0);
  await expect(composer).toBeEditable();
});

test("the home canvas transitions to chat and reveals the first reply when message flight is disabled", async ({ page }) => {
  await page.goto("/?scenario=empty&speed=slow");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setExperiencePrefs({ sendFlightEnabled: false });
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      if (root.dataset.viewTransition !== "home") return;
      observer.disconnect();
      root.dataset.sawHome = "true";
    });
    observer.observe(root, { attributeFilter: ["data-view-transition"] });
  });
  await composer.fill("首页进入对话");
  await composer.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-saw-home", "true");
  await expect(page.locator("[data-user-bubble]").last()).toContainText("首页进入对话");
  await expect(page.locator("[data-view-transition], [data-send-flight-ghost]")).toHaveCount(0);
  await expect(composer).toBeEditable();
  await page.waitForFunction(() => Array.from(CSS.highlights.keys()).some((name) =>
    name.startsWith("dsh-reveal-")
  ), null, { timeout: 25_000 });
  await expect(page.locator("[data-stream-answer]").first()).toContainText("收到");
});

test("the first drag reaches the chat handle while the previous canvas fades out", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?scenario=session");
  const handle = page.locator('[data-chat-width-handle="left"]');
  await expect(handle).toBeVisible();
  await openMainView(page, "计划");
  await expect(page.locator("#main-view-plan")).toBeVisible();
  // 固定旧快照，避免慢机器上的转场在第一次按下前就结束。
  await page.addStyleTag({ content: ":root::view-transition-old(pragent-canvas) { animation-play-state: paused !important; }" });
  await openMainView(page, "对话");
  await expect(handle).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.getAnimations().some((animation) =>
    (animation.effect as KeyframeEffect)?.pseudoElement === "::view-transition-old(pragent-canvas)" &&
    animation.playState === "paused"
  ))).toBe(true);
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y);
  await expect(page.locator("[data-chat-width-hud]")).toBeVisible();
  await page.mouse.up();
  await expect(page.locator("[data-view-transition], [data-view-capture]")).toHaveCount(0);
});

test("sidebar keyboard resizing and rapid tab sorting preserve focus and the active panel", async ({ page }) => {
  await page.goto("/?scenario=session");
  const resize = page.locator('.pragent-desktop-sidebar [role="separator"]');
  await resize.press("ArrowRight");
  await expect(resize).toHaveAttribute("aria-valuenow", "296");
  await expect(page.locator(".pragent-desktop-sidebar aside")).toHaveCSS("width", "296px");
  await expect(page.locator(".pragent-title-controls")).toHaveCSS("width", "296px");
  await resize.press("ArrowLeft");
  await expect(resize).toBeFocused();
  for (const name of ["文件", "变更", "计划"]) await openMainView(page, name);
  const plan = page.locator("#main-tab-plan");
  const tools = page.locator('.pragent-tool-tabs [role="tab"]');
  await plan.press("Shift+Home");
  await expect(tools.first()).toHaveAttribute("id", "main-tab-plan");
  await plan.press("Shift+End");
  await expect(tools.last()).toHaveAttribute("id", "main-tab-plan");
  await expect(plan).toBeFocused();
  await expect(page.locator("#main-view-plan")).toBeVisible();
  await expect(page.locator("[data-view-transition]")).toHaveCount(0);
});
