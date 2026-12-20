import { expect, test } from "@playwright/test";

// Minimal 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1QAAAAASUVORK5CYII=",
  "base64"
);

test("renders mixed images + text cleanly and styles user links as blue clickable anchors", async ({
  page,
}) => {
  await page.goto("/?scenario=session");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: TINY_PNG },
    { name: "second.png", mimeType: "image/png", buffer: TINY_PNG },
  ]);

  const composerCard = page.locator(".dsw-shadow-composer").filter({ has: composer });
  await expect(composerCard.getByRole("button", { name: "预览图片" })).toHaveCount(2);

  await composer.fill(
    "请看截图和链接：https://example.com/docs?q=1，以及 [项目主页](https://github.com/Nwflower/dsh-claude-style)"
  );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  const bubble = page.locator("[data-user-bubble]").last();
  await expect(bubble).toBeVisible();

  // Images sit separately above the text bubble with 2 thumbnails arranged side-by-side.
  const gallery = page.locator("[data-user-image-gallery]").last();
  await expect(gallery).toBeVisible();
  await expect(gallery.locator("img")).toHaveCount(2);

  const firstLink = bubble.getByRole("link", { name: "https://example.com/docs?q=1" });
  const mdLink = bubble.getByRole("link", { name: "项目主页" });
  await expect(firstLink).toHaveAttribute("href", "https://example.com/docs?q=1");
  await expect(mdLink).toHaveAttribute("href", "https://github.com/Nwflower/dsh-claude-style");

  // 发送后列表还在跟随滚动，必须在同一帧比较同一条消息的相对位置。
  const layout = await firstLink.evaluate((link) => {
    const bubble = link.closest("[data-user-bubble]")!;
    const gallery = bubble.parentElement!.querySelector("[data-user-image-gallery]")!;
    const [a, b] = Array.from(gallery.querySelectorAll("img"), (img) => img.getBoundingClientRect());
    const top = bubble.getBoundingClientRect().top;
    return {
      thumbOffset: Math.abs(a.y - b.y),
      thumbDistance: b.x - a.x,
      galleryGap: top - gallery.getBoundingClientRect().bottom,
      linkOffset: link.getBoundingClientRect().top - top,
    };
  });
  expect(layout.thumbOffset).toBeLessThanOrEqual(4);
  expect(layout.thumbDistance).toBeGreaterThan(0);
  expect(layout.galleryGap).toBeGreaterThan(0);
  expect(layout.linkOffset).toBeGreaterThanOrEqual(0);

  // 点击已落定的消息，避免临时气泡被历史消息替换时带走它的预览弹窗。
  await expect(page.locator('[data-turn-id^="pending-"]')).toHaveCount(0);

  // Clicking a link opens it via the Tauri opener plugin rather than navigating the webview.
  await firstLink.click();
  await expect
    .poll(() =>
      page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("plugin:opener|open_url"))
    )
    .toBe(true);

  // Clicking an image thumbnail opens the full-size preview dialog.
  await gallery.locator("button").first().click();
  await expect(page.getByRole("dialog", { name: "预览图片" })).toBeVisible();
});

test("composer seat backdrop never extends above the footer to fade body text", async ({ page }) => {
  await page.goto("/?scenario=long&theme=light");
  const seat = page.locator("#main-view-chat .dsw-composer-seat");
  await expect(seat).toHaveCount(1);
  const pseudo = await seat.evaluate((el) => {
    const style = getComputedStyle(el, "::before");
    return {
      top: Number.parseFloat(style.top),
      bottom: Number.parseFloat(style.bottom),
      height: Number.parseFloat(style.height),
      seatHeight: el.getBoundingClientRect().height,
    };
  });
  expect(pseudo.top).toBeGreaterThanOrEqual(0);
  expect(pseudo.bottom).toBeLessThanOrEqual(0);
  expect(pseudo.height).toBeLessThanOrEqual(pseudo.seatHeight + 1);
  const canvas = seat.locator("[data-aurora-wave]");
  await expect(canvas).toBeVisible();
  const footer = (await seat.boundingBox())!;
  const wave = (await canvas.boundingBox())!;
  expect(wave.y).toBeGreaterThanOrEqual(footer.y);
  expect(wave.y + wave.height).toBeLessThanOrEqual(footer.y + footer.height + 1);
});
