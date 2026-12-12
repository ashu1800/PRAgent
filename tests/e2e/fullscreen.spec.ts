import { expect, test, type Page } from "@playwright/test";

// F11 toggles the window between fullscreen and windowed mode (src/hooks/useFullscreenHotkey.ts).
// The browser mock records the window command and its requested value.

const calls = (page: Page) =>
  page.evaluate(() => (window.__PRAGENT_MOCK__?.calls ?? []) as string[]);
const fullscreenRequests = async (page: Page) =>
  (await calls(page)).filter((cmd) => cmd.startsWith("fullscreen:"));

test("F11 toggles fullscreen on and off", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();

  await page.keyboard.press("F11");
  await expect.poll(() => fullscreenRequests(page)).toEqual(["fullscreen:true"]);

  await page.keyboard.press("F11");
  await expect.poll(() => fullscreenRequests(page)).toEqual(["fullscreen:true", "fullscreen:false"]);
});

test("F11 works while typing in the composer and with a dialog open", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.click();
  await composer.press("F11");
  await expect.poll(() => fullscreenRequests(page)).toEqual(["fullscreen:true"]);

  await page.getByRole("button", { name: /设置|Settings/i }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Agent", exact: true }).click();
  await page.keyboard.press("F11");
  await expect.poll(() => fullscreenRequests(page)).toEqual(["fullscreen:true", "fullscreen:false"]);
});

test("F11 ignores modifier combinations and key auto-repeat", async ({ page }) => {
  await page.goto("/?scenario=session");
  // The mock IPC is imported before React mounts, so wait for the shell before sending keys.
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();

  await page.keyboard.press("Shift+F11");
  await page.keyboard.press("Control+F11");
  await page.keyboard.press("Alt+F11");

  await page.keyboard.down("F11");
  // Holding a physical key down repeats the keydown (event.repeat = true). A repeat must not
  // toggle again, otherwise holding F11 would flip the window back and forth.
  await page.evaluate(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F11", code: "F11", repeat: true, bubbles: true, cancelable: true })
    );
  });
  await page.keyboard.up("F11");

  await expect.poll(() => fullscreenRequests(page)).toEqual(["fullscreen:true"]);
});

test("the shortcut cheatsheet lists F11", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.keyboard.press("Control+Slash");
  const dialog = page.getByRole("dialog", { name: /快捷键总表|Keyboard Shortcuts/i });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("全屏", { exact: true })).toBeVisible();
  await expect(dialog.getByText("F11", { exact: true })).toBeVisible();
});
