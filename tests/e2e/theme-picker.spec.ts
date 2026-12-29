import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const triggerLabel = "切换主题";
const axeTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

test("the palette picker previews and saves a preset independently of brightness", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  const root = page.locator("html");
  const trigger = page.getByRole("button", { name: triggerLabel, exact: true });
  const brightness = page.getByRole("button", { name: /^外观主题:/ });
  const options = page.getByRole("menu", { name: triggerLabel });

  await expect(trigger).toBeVisible();
  const left = (await trigger.boundingBox())!;
  const right = (await brightness.boundingBox())!;
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);
  await trigger.click();
  await expect(options).toHaveAccessibleDescription("浅色预览");
  await expect(options.getByRole("menuitemradio")).toHaveCount(6);
  await expect(options.getByRole("menuitemradio", { checked: true })).toHaveAccessibleName("极光磨砂");
  const forest = options.getByRole("menuitemradio", { name: "森野苔绿", exact: true });
  await expect(forest).toHaveAccessibleDescription("枝叶剪影 · 柔和苔绿");
  await forest.hover();
  await expect(root).toHaveAttribute("data-palette", "aurora");
  const previewCanvas = await forest.locator(".pragent-theme-preview").evaluate((element) =>
    getComputedStyle(element).getPropertyValue("--ui-bg-canvas").trim()
  );
  const checkContrast = () => new AxeBuilder({ page }).include(".pragent-theme-picker").withTags(axeTags).analyze();
  expect((await checkContrast()).violations).toEqual([]);

  await forest.click();
  await expect(options).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(root).toHaveAttribute("data-palette", "forest");
  await expect(root).toHaveAttribute("data-theme", "light");
  expect(await root.evaluate((element) => getComputedStyle(element).getPropertyValue("--ui-bg-canvas").trim())).toBe(previewCanvas);

  await trigger.click();
  await brightness.click();
  await expect(options).toBeHidden();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(root).toHaveAttribute("data-palette", "forest");
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await trigger.click();
  await expect(options).toHaveAccessibleDescription("深色预览");
  await expect(options.getByRole("menuitemradio", { checked: true })).toHaveAccessibleName("森野苔绿");
  expect((await checkContrast()).violations).toEqual([]);
});

test("light presets keep sidebar hints, message links, edit previews and primary actions readable", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await page.getByRole("button", { name: triggerLabel, exact: true }).click();
  const previews = page.locator('.pragent-theme-picker .pragent-theme-preview[data-theme="light"]');
  await expect(previews).toHaveCount(6);

  // 渐变和半透明层可能让 axe 跳过检查，直接核对每套预览中的底色与文字色。
  const ratios = await previews.evaluateAll((elements) => {
    const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const pairs = [
      ["bg-sidebar", "text-muted"],
      ["bg-hover-solid", "text-muted"],
      ["bg-user-bubble", "accent-ink"],
      ["brand", "brand-fg"],
      // 工具审批里的增删预览使用半透明底色，下面是浮层的实色背景。
      ["diff-add-bg", "diff-add-text", "bg-elevated"],
      ["diff-del-bg", "diff-del-text", "bg-elevated"],
    ];
    return elements.flatMap((element) => {
      const style = getComputedStyle(element);
      const paint = (name: string) => {
        const color = style.getPropertyValue(`--ui-${name}`).trim();
        if (!CSS.supports("color", color)) throw new Error(`Invalid --ui-${name} for ${element.getAttribute("data-palette")}`);
        pixel.fillStyle = color;
        pixel.fillRect(0, 0, 1, 1);
      };
      const luminance = (name: string, base?: string) => {
        if (base) paint(base);
        paint(name);
        const [red, green, blue] = Array.from(pixel.getImageData(0, 0, 1, 1).data, (byte) => {
          const value = byte / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      };
      return pairs.map(([bg, fg, base]) => {
        const a = luminance(bg, base);
        const b = luminance(fg);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        return { pair: `${element.getAttribute("data-palette")} ${fg} on ${bg}`, ratio };
      });
    });
  });
  for (const { pair, ratio } of ratios) expect(ratio, pair).toBeGreaterThanOrEqual(4.5);
});

test("the open settings backdrop follows the selected light preset and brightness", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?scenario=session&theme=light");
  await page.getByRole("button", { name: /^软件设置/ }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const shade = () => page.locator(".pragent-settings-backdrop").evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "外观与对话", exact: true }).click();
  const aurora = await shade();
  await dialog.getByRole("button", { name: /森野苔绿/ }).click();
  await expect.poll(shade).not.toBe(aurora);
  const forest = await shade();
  await dialog.getByRole("button", { name: "深色", exact: true }).click();
  await expect.poll(shade).not.toBe(forest);
  await dialog.getByRole("button", { name: "浅色", exact: true }).click();
  await expect.poll(shade).toBe(forest);
});

test("classic home artwork follows each light preset, dims in dark, and stays out of forced colors", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?scenario=empty&theme=light");
  const art = page.locator(".pragent-classic-home .ui-hero-aura");
  const background = () => art.evaluate((element) => getComputedStyle(element, "::after").backgroundImage);
  const trigger = page.getByRole("button", { name: triggerLabel, exact: true });
  const images = new Set<string>();
  for (let i = 0; i < 6; i++) {
    await trigger.click();
    await page.getByRole("menuitemradio").nth(i).click();
    const image = await background();
    expect(image).toMatch(/^url\(/);
    images.add(image);
  }
  expect(images.size).toBe(6);

  await page.setViewportSize({ width: 640, height: 420 });
  expect(await background()).toBe("none");
  await page.setViewportSize({ width: 1347, height: 932 });
  await page.emulateMedia({ forcedColors: "active" });
  await expect.poll(background).toBe("none");
  await page.emulateMedia({ forcedColors: "none" });
  await expect.poll(background).toMatch(/^url\(/);
  await page.getByRole("button", { name: /^外观主题:/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(background).toMatch(/^url\(/);
  await expect.poll(() => art.evaluate((element) => getComputedStyle(element, "::after").opacity)).toBe("0.22");
  await expect.poll(() => art.evaluate((element) => getComputedStyle(element, "::after").maskImage)).toContain("linear-gradient");
  await page.emulateMedia({ forcedColors: "active" });
  await expect.poll(background).toBe("none");
  await page.emulateMedia({ forcedColors: "none" });
  await expect.poll(background).toMatch(/^url\(/);
});

test("the palette picker supports keyboard selection and returns to the sidebar tab order", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" })));
  await page.goto("/?scenario=session");
  const trigger = page.getByRole("button", { name: "Choose theme", exact: true });
  const options = page.getByRole("menu", { name: "Choose theme" });
  const aurora = options.getByRole("menuitemradio", { name: "Aurora Glass", exact: true });
  const claude = options.getByRole("menuitemradio", { name: "Claude Editorial", exact: true });
  const rose = options.getByRole("menuitemradio", { name: "Rose Ink", exact: true });
  const root = page.locator("html");

  await trigger.press("ArrowDown");
  await expect(aurora).toBeFocused();
  await page.keyboard.press("End");
  await expect(rose).toBeFocused();
  await page.keyboard.press("Home");
  await expect(aurora).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(claude).toBeFocused();
  await expect(root).toHaveAttribute("data-palette", "aurora");
  await page.keyboard.press("Escape");
  await expect(options).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.press("Enter");
  await page.keyboard.press("Tab");
  await expect(options).toBeHidden();
  await expect(page.getByRole("button", { name: /^Theme:/ })).toBeFocused();

  await trigger.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(options).toBeHidden();
  await expect(root).toHaveAttribute("data-palette", "claude");
  await expect(trigger).toBeFocused();
});

test("the drawer palette picker keeps the keyboard focus visible after a viewport resize", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?scenario=session");
  await page.getByRole("button", { name: /展开侧边栏/ }).click();
  const trigger = page.getByRole("button", { name: triggerLabel, exact: true });
  const menu = page.getByRole("menu", { name: triggerLabel });
  const rose = menu.getByRole("menuitemradio", { name: "蔷薇绯红", exact: true });

  await trigger.press("ArrowDown");
  await expect(menu).toBeVisible();
  await page.keyboard.press("End");
  await expect(rose).toBeFocused();
  await expect(rose).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 320, height: 360 });
  await expect(rose).toBeInViewport({ ratio: 1 });
  const fitsMenu = () =>
    rose.evaluate((item) => {
      const menu = item.closest<HTMLElement>("[role=menu]")!;
      const itemRect = item.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      return itemRect.top >= menuRect.top && itemRect.bottom <= menuRect.bottom;
    });
  await expect.poll(fitsMenu).toBe(true);
  await expect(rose).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "rose");
  await expect(trigger).toBeFocused();

  await trigger.press("ArrowDown");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "rose");
  await expect(trigger).toBeFocused();
});

test("the English picker keeps its focused option visible after resizing at 17px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() =>
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en", fontSize: 17 }))
  );
  await page.goto("/?scenario=session");
  await page.getByRole("button", { name: /Expand sidebar/ }).click();
  const trigger = page.getByRole("button", { name: "Choose theme", exact: true });
  const menu = page.getByRole("menu", { name: "Choose theme" });
  const rose = menu.getByRole("menuitemradio", { name: "Rose Ink", exact: true });

  await trigger.press("ArrowDown");
  await expect(menu).toBeVisible();
  await page.keyboard.press("End");
  await expect(rose).toBeFocused();
  await expect(rose).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 320, height: 360 });
  const fitsMenu = () =>
    rose.evaluate((item) => {
      const menu = item.closest<HTMLElement>("[role=menu]")!;
      const itemRect = item.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      return itemRect.top >= menuRect.top && itemRect.bottom <= menuRect.bottom;
    });
  await expect.poll(fitsMenu).toBe(true);
  await expect(rose).toBeInViewport({ ratio: 0.99 });
  await expect(rose).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "aurora");
  await expect(trigger).toBeFocused();
});

test("the drawer palette picker fits and scrolls in a short, narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 360 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?scenario=session");
  await page.getByRole("button", { name: /展开侧边栏/ }).click();
  const trigger = page.getByRole("button", { name: triggerLabel, exact: true });
  await trigger.click();

  const panel = page.locator(".pragent-theme-picker");
  const menu = page.getByRole("menu", { name: triggerLabel });
  const rose = menu.getByRole("menuitemradio", { name: "蔷薇绯红", exact: true });
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(panel).toHaveCSS("animation-name", "none");
  await page.keyboard.press("End");
  await expect(rose).toBeFocused();
  await expect(rose).toBeInViewport({ ratio: 1 });
  await expect.poll(() => menu.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await rose.click();
  await expect(panel).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "rose");
  await expect(trigger).toBeFocused();
});
