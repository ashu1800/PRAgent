import { expect, test, type Page } from "@playwright/test";

async function sendPrompt(page: Page) {
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试文件右键菜单");
  await composer.press("Enter");
  await expect(page.locator('a[data-local-file-link="docs/report.html"]')).toBeVisible();
}

async function openMenu(page: Page, target: ReturnType<Page["locator"]>) {
  await target.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "文件链接操作" });
  await expect(menu).toBeVisible();
  return menu;
}

test("prose local file links expose the custom right-click menu and file actions", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/?scenario=session&theme=light");
  await sendPrompt(page);

  const htmlLink = page.locator('a[data-local-file-link="docs/report.html"]');
  const bareLink = page.locator('a[data-local-file-link="docs/theme.css"]');
  const chip = page.locator('button[data-local-file-link="docs/note.md"]');
  await expect(htmlLink).toBeVisible();
  await expect(bareLink).toBeVisible();
  await expect(chip).toBeVisible();

  let menu = await openMenu(page, htmlLink);
  await expect(menu.getByRole("menuitem")).toHaveText([
    "外部浏览器打开",
    "用系统默认应用打开",
    "打开所在文件夹",
    "复制文件路径",
    "复制链接地址",
  ]);
  await expect(menu.getByRole("menuitem", { name: "在侧边栏打开" })).toHaveCount(0);

  await menu.getByRole("menuitem", { name: "复制链接地址" }).click();
  await expect(menu).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    "docs/report.html"
  );

  menu = await openMenu(page, htmlLink);
  await menu.getByRole("menuitem", { name: "复制文件路径" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    String.raw`E:\demo\pragent-sample\docs\report.html`
  );

  menu = await openMenu(page, chip);
  await menu.getByRole("menuitem", { name: "外部浏览器打开" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "browser", path: String.raw`E:\demo\pragent-sample\docs\note.md` });

  menu = await openMenu(page, bareLink);
  await menu.getByRole("menuitem", { name: "用系统默认应用打开" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "default", path: String.raw`E:\demo\pragent-sample\docs\theme.css` });

  menu = await openMenu(page, htmlLink);
  await menu.getByRole("menuitem", { name: "打开所在文件夹" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "reveal", path: String.raw`E:\demo\pragent-sample\docs\report.html` });

  menu = await openMenu(page, chip);
  const actions = menu.getByRole("menuitem");
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(actions.last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(actions.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(chip).toBeFocused();

  menu = await openMenu(page, htmlLink);
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(htmlLink).not.toBeFocused();
});

test("Ctrl+click opens local HTML in the default browser and leaves other file links unchanged", async ({
  page,
}) => {
  await page.goto("/?scenario=session&theme=light");
  await sendPrompt(page);

  const htmlLink = page.locator('a[data-local-file-link="docs/report.html"]');
  const bareLink = page.locator('a[data-local-file-link="docs/theme.css"]');

  await htmlLink.click({ modifiers: ["Control"] });
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "browser", path: String.raw`E:\demo\pragent-sample\docs\report.html` });
  await expect(page.locator("#main-view-chat")).toBeVisible();

  await htmlLink.click();
  await expect(page.locator("#main-view-files")).toBeVisible();
  await expect(page.getByTestId("files-preview-pane").locator(".pragent-wb-path")).toHaveAttribute(
    "title",
    "docs/report.html"
  );

  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await bareLink.click({ modifiers: ["Control"] });
  await expect(page.locator("#main-view-files")).toBeVisible();
  await expect(page.getByTestId("files-preview-pane").locator(".pragent-wb-path")).toHaveAttribute(
    "title",
    "docs/theme.css"
  );
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "browser", path: String.raw`E:\demo\pragent-sample\docs\report.html` });

  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  const htmlChip = page.locator('button[data-local-file-link="docs/轻量报告.HTM"]');
  await htmlChip.click({ modifiers: ["Control"] });
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile))
    .toEqual({ action: "browser", path: String.raw`E:\demo\pragent-sample\docs\轻量报告.HTM` });
  await expect(page.locator("#main-view-chat")).toBeVisible();
});

test("source file links skip the context menu and open the Files preview on left click", async ({
  page,
}) => {
  await page.goto("/?scenario=session&theme=light");
  await sendPrompt(page);

  const sourceLink = page.locator(
    'a[data-local-file-link="src/components/chat/Composer.tsx"]'
  );
  await expect(sourceLink).toBeVisible();

  await sourceLink.click({ button: "right" });
  await expect(page.getByRole("menu", { name: "文件链接操作" })).toHaveCount(0);

  await sourceLink.click();
  await expect(page.locator("#main-view-files")).toBeVisible();
  const preview = page.getByTestId("files-preview-pane");
  await expect(preview.getByText("src/components/chat/Composer.tsx").first()).toBeVisible();
});
