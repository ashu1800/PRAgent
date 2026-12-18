import { expect, test } from "@playwright/test";

test("local chat links locate and highlight source lines", async ({ page }) => {
  await page.goto("/?scenario=session&lineLinks");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.keyboard.press("Control+o");
  await page.getByRole("link", { name: "查看第 2–3 行" }).click();
  const files = page.locator("#main-view-files");
  const location = files.locator('mark[data-source-line="2"]');
  await expect(files).toBeVisible();
  await expect(location).toBeInViewport();
  await expect(location).toHaveText("// … }");

  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.getByRole("link", { name: "定位第 2 行" }).click();
  await expect(files).toBeVisible();
  await expect(location).toHaveText("// …");
});

test("quoted @file references render as blue clickable chips in message body and session titles", async ({ page }) => {
  await page.goto("/?scenario=session&fileReference");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();

  const bubble = page.locator("[data-user-bubble]").last();
  const bodyChip = bubble.locator('[data-user-file-ref="docs/开发需求.md"]');
  await expect(bodyChip).toBeVisible();
  await expect(bodyChip).toHaveText("开发需求.md");
  await expect(bodyChip).toHaveClass(/pragent-file-chip/);
  await expect(bubble).not.toContainText('@"docs/开发需求.md"');
  await expect(bubble).not.toContainText("@");
  await expect(bodyChip).toHaveCSS("text-decoration-line", "underline");

  const tab = page.locator("#main-tab-chat");
  const titleChip = tab.locator('[data-user-file-ref="docs/开发需求.md"]');
  await expect(titleChip).toBeVisible();
  await expect(titleChip).toHaveText("开发需求.md");
  await expect(tab).not.toContainText("@");
  const titleColor = await titleChip.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--dsh-claude-link)";
    el.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return { actual: getComputedStyle(el).color, expected };
  });
  expect(titleColor.actual).toBe(titleColor.expected);

  const tooltip = page.getByRole("tooltip");
  await titleChip.hover();
  await expect(tooltip).toHaveText("请阅读 docs/开发需求.md 并制定开发方案。");
  await expect(titleChip).not.toHaveAttribute("title");

  const sidebarRow = page.locator("[data-session-row]").filter({ hasText: "开发需求.md" }).first();
  const sidebarChip = sidebarRow.locator('[data-user-file-ref="docs/开发需求.md"]');
  await expect(sidebarChip).toBeVisible();
  await expect(sidebarRow).not.toContainText("@");
  await sidebarChip.hover();
  await expect(tooltip).toHaveText(/^请阅读 docs\/开发需求\.md 并制定开发方案。 · .+$/);
  await expect(sidebarRow).not.toHaveAttribute("title");
  await expect(sidebarChip).not.toHaveAttribute("title");

  await bodyChip.click();
  const files = page.locator("#main-view-files");
  await expect(files).toBeVisible();
  await expect(page.getByTestId("files-preview-pane")).toContainText("docs/开发需求.md");

  await page.locator("#main-tab-chat").click();
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await sidebarChip.click();
  await expect(files).toBeVisible();
  await expect(page.getByTestId("files-preview-pane")).toContainText("docs/开发需求.md");

  await page.locator("#main-tab-chat").click();
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await titleChip.click();
  await expect(files).toBeVisible();
  await expect(page.getByTestId("files-preview-pane")).toContainText("docs/开发需求.md");
});

test("localized Downloads file links open and resolve for file actions", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light&downloadsLink");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const link = page
    .locator("button.pragent-file-chip-clickable")
    .filter({ hasText: "TelBot-首次登录密码.txt" });
  await expect(link).toBeVisible();

  await link.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "文件链接操作" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "用系统默认应用打开" }).click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.openedFile)).toEqual({
    action: "default",
    path: String.raw`C:\Users\demo\Downloads\TelBot-首次登录密码.txt`,
  });

  await link.click();
  const files = page.locator("#main-view-files");
  await expect(files).toBeVisible();
  const preview = page.getByTestId("files-preview-pane");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("TelBot-首次登录密码.txt");
  await expect(preview).toContainText("初始登录密码：mock-secret");
});
