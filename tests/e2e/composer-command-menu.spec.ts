import { expect, test } from "@playwright/test";

for (const theme of ["light", "dark"]) {
  test(`shows grouped slash commands within a short window in ${theme} mode`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 800, height: 500 });
    await page.goto(`/?scenario=session&theme=${theme}`);
    const editor = page.locator("[data-composer-input]");
    const panel = page.getByTestId("composer-command-menu");
    const commands = panel.getByRole("listbox", { name: "快捷指令" });

    await editor.fill("/");
    await expect(panel).toBeInViewport({ ratio: 1 });
    await expect(panel.locator("kbd").filter({ hasText: "Enter" })).toBeInViewport({ ratio: 1 });
    await expect(commands.getByRole("group", { name: "目标管理", exact: true })).toBeVisible();
    await expect(commands.getByRole("group", { name: "计划与时间线", exact: true })).toBeVisible();
    const [menuBox, editorBox, titleBarBox] = await Promise.all([
      panel.boundingBox(), editor.boundingBox(), page.locator("[data-titlebar-chrome]").boundingBox(),
    ]);
    expect(menuBox!.y).toBeGreaterThanOrEqual(titleBarBox!.y + titleBarBox!.height);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(editorBox!.y);
    expect(menuBox!.width).toBeLessThanOrEqual(520);
    await panel.screenshot({ path: testInfo.outputPath(`command-menu-${theme}.png`), animations: "disabled" });

    const first = commands.getByRole("option", { name: "/goal", exact: true });
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect(commands.getByRole("option", { name: /^\/goal / })).toHaveCount(0);
    await editor.press("ArrowUp");
    const last = commands.getByRole("option").last();
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(editor).toHaveAttribute("aria-activedescendant", (await last.getAttribute("id"))!);
    await expect(editor).toBeFocused();
    await editor.press("ArrowDown");
    await expect(first).toBeInViewport({ ratio: 1 });
    await editor.press("Escape");
    await expect(panel).toBeHidden();
    await expect(editor).toHaveText("/");

    await editor.fill("/goal");
    await expect(commands.getByRole("option")).toHaveCount(1);
    await expect(commands.getByRole("option", { name: "/goal", exact: true })).toBeVisible();

    await editor.fill("/pla");
    await expect(commands.getByRole("option")).toHaveCount(1);
    await commands.getByRole("option", { name: "/plan", exact: true }).click();
    await expect(editor).toHaveText("/plan");
    await expect(panel).toBeHidden();
    await expect(editor).toBeFocused();
    expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_prompt");

    await editor.fill("/timeli");
    await commands.getByRole("option", { name: "/timeline", exact: true }).click();
    await expect(editor).toHaveText("/timeline");
    await expect(panel).toBeHidden();
    await expect(editor).toBeFocused();

    await editor.fill("/goa");
    await expect(panel).toBeVisible();
    await page.getByRole("complementary").first().getByText("工作区", { exact: true }).click();
    await expect(panel).toBeHidden();

    await editor.fill("@package");
    const file = page.getByRole("option", { name: "@package.json", exact: true });
    await expect(file).toBeVisible();
    await expect(panel).toBeHidden();
    await file.click();
    await expect(editor.locator('[data-composer-file="package.json"]')).toHaveText("package.json");
  });
}
