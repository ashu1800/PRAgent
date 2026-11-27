import { expect, test } from "@playwright/test";

// One screenshot per scenario × theme, taken under frozen time and with motion disabled so
// repeated runs produce identical pixels.
const SCENARIOS = ["session", "empty", "long"] as const;
const THEMES = ["dark", "light"] as const;
const FROZEN_NOW = new Date("2026-11-27T06:00:00Z");
const FREEZE_CSS = `
  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
    caret-color: transparent !important;
  }
`;

for (const scenario of SCENARIOS) {
  for (const theme of THEMES) {
    test(`${scenario}-${theme}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      await page.clock.setFixedTime(FROZEN_NOW);
      await page.goto(`/?scenario=${scenario}&theme=${theme}`);
      await page.addStyleTag({ content: FREEZE_CSS });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);
      // Shiki highlights code blocks asynchronously after first paint.
      await page.waitForTimeout(500);

      await page.screenshot({ path: `tests/visual/__out__/${scenario}-${theme}.png` });
      expect(errors).toEqual([]);
    });
  }
}
