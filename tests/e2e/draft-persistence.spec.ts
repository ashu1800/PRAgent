import { expect, test } from "@playwright/test";

test("keeps an unsent draft across a page reload", async ({ page }) => {
  await page.goto("/?scenario=empty");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const draft = "这是一段还没发送的长草稿，关掉窗口也不能丢。";
  await composer.fill(draft);
  // The store persists on a short debounce, so type-then-reload must still land it.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("pragent-drafts-v1");
        return raw ? raw.includes("还没发送的长草稿") : false;
      })
    )
    .toBe(true);

  await page.reload();
  await expect(page.locator("[data-composer-input]")).toHaveText(draft);
});

test("keeps per-session drafts separate across reloads", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const draft = "会话草稿-重载后应恢复";
  await composer.fill(draft);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("pragent-drafts-v1")?.includes("会话草稿") ?? false))
    .toBe(true);

  await page.reload();
  await expect(page.locator("[data-composer-input]")).toHaveText(draft);
});
