import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const THEMES = ["dark", "light"] as const;

async function expectNoAxeViolations(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const violations = results.violations.map((violation) => {
    const targets = violation.nodes.map((node) => `${node.target.join(" ")} :: ${node.failureSummary?.split("\n").slice(1).join(" ") ?? ""}`);
    return `${violation.id} [${violation.impact}] ${violation.nodes.length} node(s):\n  ${targets.join("\n  ")}`;
  });
  expect(violations, `axe violations (${label}):\n${violations.join("\n")}`).toEqual([]);
}

for (const theme of THEMES) {
  test(`chat workspace passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await expect(page.locator(".prose-dsh p").first()).toBeVisible();
    await expectNoAxeViolations(page, `chat-${theme}`);
  });

  test(`settings dialog passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await page.keyboard.press("Control+Comma");
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeVisible();
    await expectNoAxeViolations(page, `settings-${theme}`);
  });

  test(`command palette passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-composer-input]")).toBeVisible();
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "命令面板" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder("搜索会话、工作区、模型或常用操作…")).toBeFocused();
    await expectNoAxeViolations(page, `command-palette-${theme}`);
  });

  test(`user question card passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    await composer.fill("测试问答");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();
    await expectNoAxeViolations(page, `user-question-${theme}`);
  });

  test(`tool approval card passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    await composer.fill("请执行需要审批的命令");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByRole("button", { name: "本次允许", exact: true })).toBeVisible();
    await expectNoAxeViolations(page, `tool-approval-${theme}`);
  });
}
