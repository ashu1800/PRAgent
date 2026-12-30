import { expect, test, type Page } from "@playwright/test";


/** 真实键入路径：聚焦、全选清除，再插入命令文本。连续 locator.fill 在 contenteditable 编辑器上会失效。 */
async function setComposerText(page: Page, text: string) {
  const editor = page.locator("[data-composer-input]");
  await editor.focus();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(text);
  await expect(editor).toHaveText(text);
}

for (const theme of ["light", "dark"]) {
  test(`shows grouped slash commands within a short window in ${theme} mode`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 800, height: 500 });
    await page.goto(`/?scenario=session&theme=${theme}`);
    const editor = page.locator("[data-composer-input]");
    const panel = page.getByTestId("composer-command-menu");
    const commands = panel.getByRole("listbox", { name: "快捷指令" });

    await setComposerText(page, "/");
    await expect(panel).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole("group")).toHaveCount(0);
    await expect(panel.locator("kbd")).toHaveCount(0);
    await expect(commands.getByRole("option", { name: "/clear", exact: true })).toBeVisible();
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

    await setComposerText(page, "/goal");
    const argumentPreview = page.getByTestId("command-argument-preview");
    await expect(argumentPreview).toContainText("[pause|resume|complete|clear|edit] | <目标描述>");
    await expect(editor).toHaveText("/goal");
    await expect(panel).toBeVisible();
    await expect(commands.getByRole("option", { name: "/goal", exact: true })).toBeVisible();
    await editor.type(" resume");
    await expect(argumentPreview).toHaveCount(0);
    await expect(editor).toHaveText("/goal resume");

    await setComposerText(page, "/code-review");
    await expect(argumentPreview).toContainText("[low|medium|high|xhigh|max]");
    await expect(argumentPreview).toContainText("[<pr#>|<branch>|<path>]");
    await expect(editor).toHaveText("/code-review");
    await editor.type(" --fix");
    await expect(argumentPreview).toHaveCount(0);
    await expect(editor).toHaveText("/code-review --fix");

    await setComposerText(page, "/goal");
    await expect(commands.getByRole("option")).toHaveCount(1);
    await expect(commands.getByRole("option", { name: "/goal", exact: true })).toBeVisible();

    await setComposerText(page, "/pla");
    await expect(commands.getByRole("option")).toHaveCount(1);
    await commands.getByRole("option", { name: "/plan", exact: true }).click();
    await expect(editor).toHaveText("/plan");
    await expect(panel).toBeHidden();
    await expect(editor).toBeFocused();
    expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_prompt");

    await setComposerText(page, "/clea");
    await commands.getByRole("option", { name: "/clear", exact: true }).click();
    await expect(editor).toHaveText("/clear");
    await expect(panel).toBeHidden();
    await expect(editor).toBeFocused();

    await setComposerText(page, "/goa");
    await expect(panel).toBeVisible();
    await page.getByRole("complementary").first().getByText("工作区", { exact: true }).click();
    await expect(panel).toBeHidden();

    await setComposerText(page, "@package");
    const file = page.getByRole("option", { name: "@package.json", exact: true });
    await expect(file).toBeVisible();
    await expect(panel).toBeHidden();
    await file.click();
    await expect(editor.locator('[data-composer-file="package.json"]')).toHaveText("package.json");
  });
}

test("localizes slash command argument previews in English", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" })));
  await page.goto("/?scenario=session");
  const editor = page.locator("[data-composer-input]");
  const preview = page.getByTestId("command-argument-preview");

  for (const [command, syntax] of [
    ["/goal", "[pause|resume|complete|clear|edit] | <objective>"],
    ["/plan", "<task>|off"],
    ["/name", "<title>"],
  ]) {
    await setComposerText(page, command);
    await expect(preview).toHaveText(`${command} ${syntax}`);
    await expect(editor).toHaveText(command);
  }
});
