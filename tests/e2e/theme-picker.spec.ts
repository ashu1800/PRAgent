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
