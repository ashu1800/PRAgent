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
  const thumbs = gallery.locator("img");
  await expect(thumbs).toHaveCount(2);

  const box1 = await thumbs.nth(0).boundingBox();
  const box2 = await thumbs.nth(1).boundingBox();
  expect(box1).not.toBeNull();
  expect(box2).not.toBeNull();
  expect(Math.abs(box1!.y - box2!.y)).toBeLessThanOrEqual(4);
  expect(box2!.x).toBeGreaterThan(box1!.x);

  const firstLink = bubble.getByRole("link", { name: "https://example.com/docs?q=1" });
  const mdLink = bubble.getByRole("link", { name: "项目主页" });
  await expect(firstLink).toHaveAttribute("href", "https://example.com/docs?q=1");
  await expect(mdLink).toHaveAttribute("href", "https://github.com/Nwflower/dsh-claude-style");

  const galleryBox = await gallery.boundingBox();
  const bubbleBox = await bubble.boundingBox();
  const linkBox = await firstLink.boundingBox();
  expect(galleryBox).not.toBeNull();
  expect(bubbleBox).not.toBeNull();
  expect(linkBox).not.toBeNull();
  expect(galleryBox!.y + galleryBox!.height).toBeLessThan(bubbleBox!.y);
  expect(linkBox!.y).toBeGreaterThanOrEqual(bubbleBox!.y);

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
