import { expect, test, type Page } from "@playwright/test";

async function openMockModel(page: Page) {
  await page.goto("/?scenario=session&theme=light");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();
  return editor;
}

test("reasoning tier dropdown hides configured tiers and appends the next tier", async ({ page }) => {
  const settings = await openMockModel(page);
  const first = settings.getByRole("combobox", { name: "档位 1" });
  await expect(first).toHaveAttribute("data-value", "low");

  await first.click();
  const firstMenu = page.getByRole("listbox", { name: "档位 1" });
  await expect(firstMenu).toBeVisible();
  await expect(firstMenu.getByRole("option", { name: "medium", exact: true })).toBeVisible();
  await expect(
    firstMenu.getByRole("option", { name: "low", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  // The tier already configured on row 2 is not listed at all.
  await expect(firstMenu.getByRole("option", { name: "high", exact: true })).toHaveCount(0);

  await firstMenu.getByRole("option", { name: "medium", exact: true }).click();
  await expect(first).toHaveAttribute("data-value", "medium");
  await expect(page.getByRole("listbox", { name: "档位 1" })).toHaveCount(0);

  // The freed tier becomes selectable again.
  await first.click();
  await expect(
    page.getByRole("listbox", { name: "档位 1" }).getByRole("option", { name: "low", exact: true })
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);

  // Current tiers are medium + high, so the add button offers xhigh, then max.
  await settings.getByRole("button", { name: /添加下一档（xhigh）/ }).click();
  await expect(settings.getByRole("combobox", { name: "档位 3" })).toHaveAttribute(
    "data-value",
    "xhigh"
  );
  await settings.getByRole("button", { name: /添加下一档（max）/ }).click();
  await expect(settings.getByRole("combobox", { name: "档位 4" })).toHaveAttribute(
    "data-value",
    "max"
  );
  await expect(settings.getByRole("button", { name: /添加下一档/ })).toHaveCount(0);
});
