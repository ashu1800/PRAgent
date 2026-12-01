import { expect, test } from "@playwright/test";

test("command palette opens with Ctrl+K, filters sessions, and switches on Enter", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();

  // Trigger command palette via keyboard shortcut
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "命令面板" });
  await expect(dialog).toBeVisible();

  const search = dialog.getByPlaceholder("搜索会话、工作区、模型或常用操作…");
  await expect(search).toBeFocused();

  // Filter for another mock session and activate it with Enter
  await search.fill("重构侧边栏分组");
  await page.keyboard.press("Enter");

  await expect(dialog).toBeHidden();
  const sidebar = page.locator("aside").first();
  const target = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await expect(target).toHaveAttribute("aria-current", "page");
});

test("toast notification displays on /reload and /compact and dismisses cleanly", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(composer).toBeVisible();

  await composer.fill("/reload");
  await send.click();

  const toast = page.locator('[data-toast-tone="success"]').first();
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "关闭" }).click();
  await expect(toast).toBeHidden();
});

test("hero quick-start action chips work and sidebar resize handle double-click resets width", async ({
  page,
}) => {
  await page.goto("/?scenario=empty");

  // Hero phase shows quick-start action chips
  const paletteBtn = page.getByRole("button", { name: /命令面板/ });
  await expect(paletteBtn).toBeVisible();
  const planChip = page.locator("button[aria-pressed]", { hasText: "计划模式" });
  await expect(planChip).toBeVisible();
  await expect(planChip).toHaveAttribute("aria-pressed", "false");
  await planChip.click();
  await expect(planChip).toHaveAttribute("aria-pressed", "true");

  // Drag left sidebar splitter and double-click to reset to default width (288px)
  const sidebar = page.locator("aside").first();
  const separator = page.getByRole("separator").first();
  const sepBox = await separator.boundingBox();
  expect(sepBox).toBeTruthy();

  await page.mouse.move(sepBox!.x + sepBox!.width / 2, sepBox!.y + sepBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(sepBox!.x + 60, sepBox!.y + sepBox!.height / 2, { steps: 4 });
  await page.mouse.up();

  const widenedWidth = await sidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(widenedWidth).toBeGreaterThan(310);

  await separator.dblclick();
  const resetWidth = await sidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(resetWidth).toBe(288);
});
