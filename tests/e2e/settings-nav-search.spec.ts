import { expect, test } from "@playwright/test";

test("settings nav search shows an empty-state hint when nothing matches and restores on clear", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await page.evaluate(async () => {
    const store = await import("/src/stores/useAppStore.ts");
    store.useAppStore.getState().openSettings("general");
  });
  const settings = page.getByRole("dialog", { name: /设置|Settings/i });
  await expect(settings).toBeVisible();

  const searchInput = settings.getByPlaceholder(/搜索设置|Search/i);
  const initialNavCount = await settings.locator("nav button").count();
  await searchInput.fill("zzzz-no-such-setting-9999");
  await expect(settings.getByRole("status")).toHaveText(/未找到匹配的设置|No matching settings found/i);

  // Enter with no matches must stay on the current section rather than jumping.
  await searchInput.press("Enter");
  await expect(settings.getByRole("heading", { name: "通用设置" })).toBeVisible();

  await settings.getByRole("button", { name: "清除搜索", exact: true }).click();
  await expect(searchInput).toHaveValue("");
  await expect(searchInput).toBeFocused();
  await expect(settings.getByRole("status")).toHaveCount(0);
  expect(await settings.locator("nav button").count()).toBe(initialNavCount);
});
