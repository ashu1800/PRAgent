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

  test(`expanded turn tools and receipt pass WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1240, height: 1800 });
    await page.goto(`/?scenario=session&theme=${theme}`);
    const turn = page.locator("[data-turn-id]").last();
    await turn.locator(".pragent-task-toggle").click();
    await turn.getByRole("button", { name: /思考过程/ }).click();
    await turn.getByRole("button", { name: /已编辑，已运行/ }).click();
    for (const name of ["已读取", "已编辑", "已运行命令"]) {
      await turn.getByRole("button", { name, exact: true }).click();
    }
    const receipt = turn.getByRole("region", { name: "本轮变更与命令" });
    await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
    await receipt.getByRole("button", { name: /^src\/lib\/format.ts/ }).click();
    await expect(turn.locator(".pragent-diff-shell")).toHaveCount(2);
    await expect(receipt.getByText("退出码 0")).toBeVisible();
    await page.mouse.move(0, 0);
    await expectNoAxeViolations(page, `expanded-turn-${theme}`);
  });

  test(`open model and reasoning picker passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await page.getByRole("button", { name: /Mock Sonnet/ }).click();
    await expect(page.getByRole("slider", { name: "推理等级" })).toBeVisible();
    await expectNoAxeViolations(page, `model-picker-${theme}`);
  });

  test(`settings dialog passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await page.keyboard.press("Control+Comma");
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeVisible();
    await expectNoAxeViolations(page, `settings-${theme}`);

    // 森野的选中项在两种亮度下都出现过文字对比度不足，弹层挂载在对话框外。
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: /森野苔绿/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", "forest");
    await settings.getByRole("button", { name: "Agent", exact: true }).click();
    const select = settings.getByRole("combobox", { name: "压缩模型" });
    await select.press("ArrowDown");
    await expect(page.getByRole("option", { selected: true })).toBeFocused();
    await expectNoAxeViolations(page, `settings-options-${theme}`);
    await page.keyboard.press("Escape");
    await expect(select).toBeFocused();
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
