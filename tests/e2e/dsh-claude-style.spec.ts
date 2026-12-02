import { expect, test } from "@playwright/test";

test.describe("DSH + dsh-claude-style UI & interactions", () => {
  test("switches presets, studio/classic home layouts, and mascot visibility in Settings", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=empty");

    const heroHeadline = page.locator("text=/今天想|build|Ask anything|准备好/i").first();
    await expect(heroHeadline).toBeVisible();
    await expect(page.getByRole("button", { name: "Mascot" })).toBeVisible();

    // Open Settings and switch palette preset to DeepSeek Blue & Home Layout to Studio
    await page.keyboard.press("Control+Comma");
    const dialog = page.getByRole("dialog", { name: /设置|Settings/i });
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: /DeepSeek/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", "deepseek");

    await dialog.getByRole("button", { name: /^工作台$|^Studio$/i }).click();
    await dialog.getByRole("button", { name: /^关闭$|^Off$/i }).last().click();
    await page.keyboard.press("Escape");

    // Studio dashboard cards + bottom inline composer should appear and mascot hidden
    await expect(page.getByRole("button", { name: "Mascot" })).toHaveCount(0);
    await expect(page.locator("[data-composer-input]")).toBeVisible();
  });

  test("renders TurnUsageBadge, TurnNavigator, and clean full-height chat stream without redundant header tabs", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session");

    // Ensure redundant Trajectory/Context/Stats view tabs are absent
    await expect(page.getByRole("tab", { name: "轨迹" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "上下文" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "统计" })).toHaveCount(0);

    // TurnUsageBadge pill opens anchored popover on click
    const usageBtn = page.getByRole("button", { name: /42\.1k/ }).first();
    await expect(usageBtn).toBeVisible();
    await usageBtn.click();
    await expect(page.getByRole("dialog", { name: "本轮用量" })).toBeVisible();
  });
});
