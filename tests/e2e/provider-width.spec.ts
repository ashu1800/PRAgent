import { expect, test } from "@playwright/test";

test("provider cards fill the available models settings width", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/?scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  const card = settings.getByText("Mock", { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-[14px]')]");
  const widths = await card.evaluate((element) => {
    const cardRect = element.getBoundingClientRect();
    const pageRect = element.parentElement!.parentElement!.getBoundingClientRect();
    return { card: cardRect.width, page: pageRect.width };
  });
  expect(widths.card).toBeGreaterThan(700);
  expect(widths.card).toBeGreaterThan(widths.page - 8);
});
