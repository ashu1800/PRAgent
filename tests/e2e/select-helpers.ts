import type { Locator, Page } from "@playwright/test";

/**
 * Helpers for the styled dropdown (`src/components/ui/Select.tsx`), which replaces the native
 * `<select>`: the trigger is a `combobox` button that carries the current value in
 * `data-value`, and the `listbox` popup is portalled to `document.body`, so it is resolved
 * from `page` rather than from the trigger's container.
 */

/** Opens the dropdown and returns its portalled listbox. */
export async function openMenu(page: Page, trigger: Locator) {
  await trigger.click();
  const name = (await trigger.getAttribute("aria-label")) ?? undefined;
  return page.getByRole("listbox", { name, exact: true });
}

/** Opens the dropdown and picks the option whose value matches. */
export async function pickOption(page: Page, trigger: Locator, value: string) {
  const menu = await openMenu(page, trigger);
  await menu.locator(`[data-value="${value}"]`).click();
}

/** Opens the dropdown and picks the option whose visible label matches. */
export async function pickOptionByName(page: Page, trigger: Locator, label: string | RegExp) {
  const menu = await openMenu(page, trigger);
  await menu.getByRole("option", { name: label }).click();
}
