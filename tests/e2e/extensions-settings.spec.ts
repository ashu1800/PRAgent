import { expect, test } from "@playwright/test";

async function openExtensions(page: import("@playwright/test").Page) {
  await page.goto("/?scenario=session&theme=light");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "扩展能力", exact: true }).click();
  return settings;
}

test("扩展能力页标题在页签上方，子页不重复显示页面标题", async ({ page }) => {
  const settings = await openExtensions(page);
  const heading = settings.getByRole("heading", { level: 1 });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveText("扩展能力");
  const skillsTab = settings.locator('[data-setting="extension.skills"]');
  const mcpTab = settings.locator('[data-setting="extension.mcp"]');
  await expect(skillsTab).toBeVisible();
  await expect(mcpTab).toBeVisible();
  await expect(skillsTab).toHaveAttribute("aria-pressed", "true");
  await expect(settings.getByRole("heading", { name: /Skills 管理|MCP 服务器/ })).toHaveCount(0);

  const headingBox = await heading.boundingBox();
  const tabsBox = await skillsTab.boundingBox();
  expect(headingBox && tabsBox).toBeTruthy();
  expect(headingBox!.y + headingBox!.height).toBeLessThan(tabsBox!.y);

  await settings.getByRole("button", { name: "MCP", exact: true }).click();
  await expect(mcpTab).toHaveAttribute("aria-pressed", "true");
  await expect(settings.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(settings.getByRole("heading", { name: "MCP 服务器", exact: true })).toHaveCount(0);
});

test("搜索切换扩展页签，清空搜索不覆盖手动选择", async ({ page }) => {
  const settings = await openExtensions(page);
  const skillsTab = settings.locator('[data-setting="extension.skills"]');
  const mcpTab = settings.locator('[data-setting="extension.mcp"]');
  const search = settings.getByPlaceholder(/搜索设置/);
  const match = settings.locator("[data-search-match]");

  await search.fill("MCP");
  await search.press("Enter");
  await expect(match).toHaveAttribute("data-setting", "extension.mcp");
  await expect(mcpTab).toHaveAttribute("aria-pressed", "true");

  await search.fill("技能");
  await search.press("Enter");
  await expect(match).toHaveAttribute("data-setting", "extension.skills");
  await expect(skillsTab).toHaveAttribute("aria-pressed", "true");

  await mcpTab.click();
  await expect(mcpTab).toHaveAttribute("aria-pressed", "true");
  await search.clear();
  await expect(settings.locator("[data-search-match]")).toHaveCount(0);
  await expect(mcpTab).toHaveAttribute("aria-pressed", "true");
});
