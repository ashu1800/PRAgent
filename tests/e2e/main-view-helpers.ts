import type { Page } from "@playwright/test";

export async function openMainView(page: Page, name: string | RegExp) {
  await page.getByRole("button", { name: /切换主视图|Switch main view/ }).click();
  await page.getByRole("option", { name, exact: true }).click();
}
