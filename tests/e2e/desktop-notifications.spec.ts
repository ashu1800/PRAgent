import { expect, test } from "@playwright/test";

test("Windows notifications use the Fluent card with the active palette", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?view=notification&preview=windows&theme=dark&palette=dusk");

  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-window", "notification");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(root).toHaveAttribute("data-palette", "dusk");

  const cards = page.locator('.dsw-desktop-notification[data-platform="windows"]');
  await expect(cards).toHaveCount(2);
  const first = cards.first();
  await expect(first).toBeVisible();
  await expect(first).toHaveAttribute("data-kind", "completed");
  await expect(first.getByText("重构侧边栏分组 · 运行完成")).toBeVisible();
  await expect(first.getByRole("button", { name: "打开会话" })).toBeVisible();
  await expect(first.getByRole("button", { name: "忽略" })).toBeAttached();

  const style = await first.evaluate((el) => {
    const computed = getComputedStyle(el);
    return {
      height: el.getBoundingClientRect().height,
      radius: computed.borderRadius,
      hasRail: Boolean(el.querySelector(".dsw-desktop-notification-rail")),
    };
  });
  // 116px is the Rust-side CARD_HEIGHT used to size and position the window.
  expect(style.height).toBe(116);
  expect(style.radius).toBe("10px");
  expect(style.hasRail).toBe(true);
});

test("macOS notifications use the rounded glass banner with its palette halo", async ({ page }) => {
  await page.goto("/?view=notification&preview=macos&theme=light&palette=parchment");

  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-window", "notification");
  await expect(root).toHaveAttribute("data-theme", "light");
  await expect(root).toHaveAttribute("data-palette", "parchment");

  const cards = page.locator('.dsw-desktop-notification[data-platform="macos"]');
  await expect(cards).toHaveCount(2);
  const first = cards.first();
  await expect(first).toBeVisible();
  await expect(first.getByText("重构侧边栏分组 · 运行完成")).toBeVisible();
  await expect(first.getByRole("button", { name: "打开会话" })).toBeVisible();

  const style = await first.evaluate((el) => {
    const computed = getComputedStyle(el);
    return {
      radius: computed.borderRadius,
      background: computed.backgroundImage,
      railShown: Boolean(
        (el.querySelector(".dsw-desktop-notification-rail") as HTMLElement | null)?.offsetParent
      ),
    };
  });
  expect(style.radius).toBe("20px");
  expect(style.background).toContain("gradient");
  expect(style.railShown).toBe(false);
});
